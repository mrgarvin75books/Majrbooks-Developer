// TEST ONLY. A small in-memory stand-in for the service-role Supabase client,
// covering what the partner endpoints use: table queries (select / insert /
// update / delete with eq, is, ilike, in, not-null, lt, limit, maybeSingle,
// single), auth.admin.getUserById, the partner RPCs (same rules as the SQL functions in
// 20261210100000_partner_integration.sql), and Storage (signed upload URLs,
// list, remove). Not imported by any deployed function.

type Row = Record<string, unknown>;
type Filter = (r: Row) => boolean;

export interface FakeStorageObject {
  size: number;
  mimetype: string;
}

export class FakeSupabase {
  tables: Record<string, Row[]> = {
    clients: [],
    partner_links: [],
    partner_token_uses: [],
    partner_document_transfers: [],
    audit_logs: [],
    team_members: [],
    partner_client_syncs: [],
  };
  /** auth.users stand-in: id -> email. */
  users = new Map<string, string>();
  /** When set, the next partner_enroll_client call fails with this message. */
  failNextEnroll: string | null = null;
  objects = new Map<string, FakeStorageObject>(); // "bucket/path" -> object
  signedPaths: string[] = [];

  private unique(table: string, row: Row): boolean {
    const rows = this.tables[table];
    if (table === "partner_token_uses") return !rows.some((r) => r.jti === row.jti);
    if (table === "partner_document_transfers") {
      return !rows.some((r) => r.partner_firm_id === row.partner_firm_id && r.idempotency_key === row.idempotency_key);
    }
    return true;
  }

  from(table: string) {
    // deno-lint-ignore no-this-alias
    const db = this;
    const filters: Filter[] = [];
    let op: "select" | "insert" | "update" | "delete" = "select";
    let payload: Row | Row[] | null = null;
    let limitN = Infinity;
    let single: "none" | "maybe" | "one" = "none";
    let returnRows = false;

    const run = (): { data: unknown; error: unknown } => {
      const rows = db.tables[table] ?? (db.tables[table] = []);
      if (op === "insert") {
        const list = Array.isArray(payload) ? payload : [payload!];
        const out: Row[] = [];
        for (const raw of list) {
          const row: Row = { id: crypto.randomUUID(), attempts: 0, created_at: new Date().toISOString(), ...raw };
          if (!db.unique(table, row)) return { data: null, error: { code: "23505", message: "duplicate key" } };
          rows.push(row);
          out.push(row);
        }
        if (!returnRows) return { data: null, error: null };
        return { data: single === "none" ? out : out[0] ?? null, error: null };
      }
      const matched = rows.filter((r) => filters.every((f) => f(r)));
      if (op === "update") {
        for (const r of matched) Object.assign(r, payload);
        return { data: returnRows ? matched : null, error: null };
      }
      if (op === "delete") {
        db.tables[table] = rows.filter((r) => !matched.includes(r));
        return { data: null, error: null };
      }
      const limited = matched.slice(0, limitN).map((r) => ({ ...r }));
      if (single === "maybe") {
        if (limited.length > 1) return { data: null, error: { message: "multiple rows" } };
        return { data: limited[0] ?? null, error: null };
      }
      if (single === "one") {
        return limited.length === 1 ? { data: limited[0], error: null } : { data: null, error: { message: "not one row" } };
      }
      return { data: limited, error: null };
    };

    const likeToRegex = (pattern: string) => {
      let re = "";
      for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === "\\" && i + 1 < pattern.length) re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        else if (c === "%" || c === "*") re += ".*";
        else if (c === "_") re += ".";
        else re += c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }
      return new RegExp(`^${re}$`, "i");
    };

    const chain = {
      select: (_cols?: string) => {
        if (op !== "select") returnRows = true;
        return chain;
      },
      insert: (v: Row | Row[]) => ((op = "insert"), (payload = v), chain),
      update: (v: Row) => ((op = "update"), (payload = v), chain),
      delete: () => ((op = "delete"), chain),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), chain),
      is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), chain),
      not: (c: string, _op: string, _v: unknown) => (filters.push((r) => r[c] !== null && r[c] !== undefined), chain),
      ilike: (c: string, p: string) => (filters.push((r) => typeof r[c] === "string" && likeToRegex(p).test(r[c] as string)), chain),
      in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), chain),
      lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), chain),
      order: () => chain,
      limit: (n: number) => ((limitN = n), chain),
      maybeSingle: () => ((single = "maybe"), Promise.resolve(run())),
      single: () => ((single = "one"), Promise.resolve(run())),
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(run()).then(resolve, reject),
    };
    return chain;
  }

  rpc(name: string, args: Record<string, unknown>) {
    const clients = this.tables.clients;
    if (name === "partner_create_client") {
      const existing = clients.find((c) => c.user_id === args.p_owner && c.external_ref === args.p_external_ref);
      if (existing) return Promise.resolve({ data: existing.id, error: null });
      const id = crypto.randomUUID();
      clients.push({
        id,
        user_id: args.p_owner,
        client_name: String(args.p_client_name).trim(),
        email: args.p_email ?? null,
        business_name: args.p_business_name ?? null,
        external_ref: args.p_external_ref,
      });
      return Promise.resolve({ data: id, error: null });
    }
    if (name === "partner_link_client") {
      const c = clients.find((x) => x.id === args.p_client_id && x.user_id === args.p_owner);
      if (!c) return Promise.resolve({ data: "not_found", error: null });
      if (c.external_ref === args.p_external_ref) return Promise.resolve({ data: "already", error: null });
      if (c.external_ref) return Promise.resolve({ data: "conflict", error: null });
      if (clients.some((x) => x.user_id === args.p_owner && x.external_ref === args.p_external_ref)) {
        return Promise.resolve({ data: "conflict", error: null });
      }
      c.external_ref = args.p_external_ref;
      return Promise.resolve({ data: "linked", error: null });
    }
    if (name === "partner_enroll_client") return Promise.resolve(this.enroll(args));
    return Promise.resolve({ data: null, error: { message: `unknown rpc ${name}` } });
  }

  /** Same rules as public.partner_enroll_client (20261215100000_partner_client_enroll.sql). */
  private enroll(args: Record<string, unknown>): { data: unknown; error: unknown } {
    if (this.failNextEnroll) {
      const message = this.failNextEnroll;
      this.failNextEnroll = null;
      return { data: null, error: { message } };
    }
    const keys = ["client_name", "email", "phone", "business_name", "address", "client_type", "tax_id", "service_type", "notes"];
    const raw = (args.p_fields ?? {}) as Record<string, unknown>;
    const f: Record<string, string> = {};
    for (const k of keys) if (typeof raw[k] === "string" && (raw[k] as string).trim()) f[k] = (raw[k] as string).trim();
    const staff = typeof raw.assigned_staff_id === "string" && raw.assigned_staff_id ? raw.assigned_staff_id : null;
    const owner = args.p_owner, ref = args.p_external_ref, linkTo = args.p_link_to ?? null;
    const clients = this.tables.clients;
    const row = (id: unknown, outcome: string, filled: string[] = []) => ({ data: [{ client_id: id, outcome, filled }], error: null });

    let c = clients.find((x) => x.user_id === owner && x.external_ref === ref);
    let outcome: string;
    if (c) {
      if (linkTo && linkTo !== c.id) return row(c.id, "conflict");
      outcome = "already_linked";
    } else if (linkTo) {
      c = clients.find((x) => x.id === linkTo && x.user_id === owner);
      if (!c) return row(null, "not_found");
      if (c.external_ref) return row(c.id, "conflict");
      outcome = "linked";
    } else {
      if (!f.client_name) return { data: null, error: { message: "client_name is required to create a client" } };
      const id = crypto.randomUUID();
      clients.push({ id, user_id: owner, external_ref: ref, ...Object.fromEntries(keys.map((k) => [k, f[k] ?? null])), assigned_staff_id: staff });
      const filled = Object.keys(f).sort();
      if (staff) filled.push("assigned_staff_id");
      return row(id, "created", filled);
    }
    const filled: string[] = [];
    for (const k of keys) {
      if (k === "client_name" || !f[k]) continue;
      if (!String(c[k] ?? "").trim()) filled.push(k);
    }
    if (staff && !c.assigned_staff_id) filled.push("assigned_staff_id");
    c.external_ref = ref;
    for (const k of filled) c[k] = k === "assigned_staff_id" ? staff : f[k];
    return row(c.id, outcome, filled.sort());
  }

  get auth() {
    return {
      admin: {
        getUserById: (id: string) =>
          Promise.resolve(
            this.users.has(id)
              ? { data: { user: { id, email: this.users.get(id) } }, error: null }
              : { data: { user: null }, error: { message: "User not found" } },
          ),
      },
    };
  }

  get storage() {
    // deno-lint-ignore no-this-alias
    const db = this;
    return {
      from: (bucket: string) => ({
        createSignedUploadUrl: (path: string) => {
          if (db.objects.has(`${bucket}/${path}`)) {
            return Promise.resolve({ data: null, error: { message: "The resource already exists" } });
          }
          db.signedPaths.push(path);
          return Promise.resolve({
            data: { signedUrl: `https://fake.supabase.co/storage/v1/object/upload/sign/${bucket}/${encodeURI(path)}?token=tok`, token: "tok", path },
            error: null,
          });
        },
        list: (folder: string, opts: { search?: string } = {}) => {
          const prefix = `${bucket}/${folder}/`;
          const data = [...db.objects.entries()]
            .filter(([k]) => k.startsWith(prefix) && !k.slice(prefix.length).includes("/"))
            .map(([k, o]) => ({ name: k.slice(prefix.length), id: "obj", metadata: { size: o.size, mimetype: o.mimetype } }))
            .filter((o) => !opts.search || o.name.includes(opts.search));
          return Promise.resolve({ data, error: null });
        },
        remove: (paths: string[]) => {
          for (const p of paths) db.objects.delete(`${bucket}/${p}`);
          return Promise.resolve({ data: [], error: null });
        },
      }),
    };
  }

  /** Simulates MAJR Pro PUTting a file to a signed URL. */
  upload(path: string, size: number, mimetype = "application/pdf") {
    this.objects.set(`client-documents/${path}`, { size, mimetype });
  }
}
