import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { businessNav, clientNav, filterNav, flattenNav, practiceNav, type NavContext } from "./navigation";

const root = resolve(__dirname, "../../..");
const appSource = readFileSync(resolve(root, "src/App.tsx"), "utf8");
const layoutSource = readFileSync(resolve(root, "src/components/Layout.tsx"), "utf8");

/** Route patterns from App.tsx, turned into matchers ("/invoice/:id?" etc.). */
const routes = [...appSource.matchAll(/<Route\s+path="([^"]+)"/g)]
  .map((m) => m[1])
  .filter((p) => p !== "*");
const matchers = routes.map((p) => {
  const pattern = p
    .split("/")
    .map((seg) => (seg.startsWith(":") ? (seg.endsWith("?") ? "(?:/[^/]+)?" : "/[^/]+") : seg ? `/${seg}` : ""))
    .join("");
  return new RegExp(`^${pattern || "/"}$`);
});
const routeExists = (path: string) => {
  const base = path.split("?")[0];
  return matchers.some((re) => re.test(base));
};

/** Paths in the sidebar that Layout.tsx renders (navSections and the Your Books bookmarks). */
const layoutPaths = [...layoutSource.matchAll(/path:\s*"([^"]+)"/g)].map((m) => m[1]);

describe("navigation", () => {
  it("reads routes from App.tsx", () => {
    expect(routes.length).toBeGreaterThan(50);
    expect(routeExists("/invoice/new")).toBe(true);
    expect(routeExists("/no-such-page")).toBe(false);
  });

  it("every sidebar link in Layout.tsx leads to a real route", () => {
    const internal = layoutPaths.filter((p) => p.startsWith("/"));
    expect(internal.length).toBeGreaterThan(40);
    expect(internal.filter((p) => !routeExists(p))).toEqual([]);
  });

  it("every search/nav definition leads to a real route", () => {
    const all = flattenNav([...businessNav, ...practiceNav, ...clientNav]).filter((l) => !l.external);
    expect(all.filter((l) => !routeExists(l.path)).map((l) => l.path)).toEqual([]);
  });

  it("the practice sidebar has the brief's Accounting, Sales & Billing and Reports groups", () => {
    for (const title of ['title: "Accounting"', 'title: "Sales & Billing"', 'title: "Reports"']) {
      expect(layoutSource).toContain(title);
    }
    // The step A–E pages are reachable from the rendered sidebar, not only from search.
    for (const p of [
      "/books/transactions", "/books/reconcile", "/bank-accounts", "/general-ledger", "/trial-balance",
      "/recurring-invoices", "/billing-arrangements", "/ar-aging", "/statements",
    ]) {
      expect(layoutPaths).toContain(p);
    }
  });

  it("search offers the new pages to a practice user and hides admin pages from staff", () => {
    const staff: NavContext = { isAdmin: false, isOwner: false, isStaff: true, canKeepBooks: true };
    const paths = flattenNav(filterNav(practiceNav, staff, () => true)).map((l) => l.path);
    for (const p of ["/recurring-invoices", "/ar-aging", "/statements", "/trial-balance", "/books/reconcile"]) {
      expect(paths).toContain(p);
    }
    expect(paths).not.toContain("/team");
    expect(paths).not.toContain("/billing/client-subscriptions");
  });

  it("plan gating drops a module's groups", () => {
    const owner: NavContext = { isAdmin: false, isOwner: true, isStaff: false, canKeepBooks: true };
    const paths = flattenNav(filterNav(practiceNav, owner, (m) => m !== "invoices")).map((l) => l.path);
    expect(paths).not.toContain("/recurring-invoices");
    expect(paths).toContain("/books/transactions");
  });
});
