export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "13.0.5"
  }
  public: {
    Tables: {
      fi_findings: {
        Row: {
          id: string
          business_id: string
          client_id: string | null
          check_key: string
          dedupe_key: string
          period: string | null
          category: string
          severity: string
          title: string
          what_detected: string
          why_it_matters: string
          possible_impact: string
          staff_action: string
          facts: Json
          measure: number
          status: string
          assigned_to: string | null
          reviewed_by: string | null
          reviewed_at: string | null
          closed_by: string | null
          closed_at: string | null
          closed_reason: string | null
          first_detected_at: string
          last_detected_at: string
          cleared_at: string | null
          last_run_id: string | null
        }
        Insert: never
        Update: never
        Relationships: []
      }
      fi_finding_evidence: {
        Row: {
          id: string
          finding_id: string
          business_id: string
          kind: string
          entry_id: string | null
          bank_line_id: string | null
          account_id: string | null
          document_id?: string | null
          label: string
          item_date: string | null
          amount: number | null
          sort: number
        }
        Insert: never
        Update: never
        Relationships: []
      }
      fi_finding_events: {
        Row: {
          id: string
          finding_id: string
          business_id: string
          actor: string | null
          kind: string
          from_value: string | null
          to_value: string | null
          note: string | null
          created_at: string
        }
        Insert: never
        Update: never
        Relationships: []
      }
      fi_insights: {
        Row: {
          id: string
          business_id: string
          run_id: string
          position: number
          title: string
          explanation: string
          next_step: string
          client_text: string | null
          figures: Json
          finding_ids: string[]
          status: string
          edited: boolean
          decided_by: string | null
          decided_at: string | null
          decision_reason: string | null
          created_at: string
        }
        Insert: never
        Update: never
        Relationships: []
      }
      fi_recommendations: {
        Row: {
          id: string
          finding_id: string
          business_id: string
          body: string
          status: string
          source: string
          edited: boolean
          decided_by: string | null
          decided_at: string | null
          decision_reason: string | null
          created_at: string
        }
        Insert: never
        Update: never
        Relationships: []
      }
      alerts: {
        Row: {
          alert_type: string
          created_at: string
          expires_at: string | null
          id: string
          is_dismissed: boolean
          is_read: boolean
          message: string | null
          reference_id: string | null
          reference_type: string | null
          severity: string
          title: string
          user_id: string
        }
        Insert: {
          alert_type: string
          created_at?: string
          expires_at?: string | null
          id?: string
          is_dismissed?: boolean
          is_read?: boolean
          message?: string | null
          reference_id?: string | null
          reference_type?: string | null
          severity?: string
          title: string
          user_id: string
        }
        Update: {
          alert_type?: string
          created_at?: string
          expires_at?: string | null
          id?: string
          is_dismissed?: boolean
          is_read?: boolean
          message?: string | null
          reference_id?: string | null
          reference_type?: string | null
          severity?: string
          title?: string
          user_id?: string
        }
        Relationships: []
      }
      app_user_roles: {
        Row: {
          created_at: string
          id: string
          role: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          role?: Database["public"]["Enums"]["app_role"]
          user_id?: string
        }
        Relationships: []
      }
      audit_logs: {
        Row: {
          business_id: string | null
          action: string
          created_at: string
          details: Json | null
          entity_id: string | null
          entity_type: string
          id: string
          ip_address: string | null
          owner_id: string
          team_member_id: string | null
          user_id: string | null
        }
        Insert: {
          business_id?: string | null
          action: string
          created_at?: string
          details?: Json | null
          entity_id?: string | null
          entity_type: string
          id?: string
          ip_address?: string | null
          owner_id: string
          team_member_id?: string | null
          user_id?: string | null
        }
        Update: {
          business_id?: string | null
          action?: string
          created_at?: string
          details?: Json | null
          entity_id?: string | null
          entity_type?: string
          id?: string
          ip_address?: string | null
          owner_id?: string
          team_member_id?: string | null
          user_id?: string | null
        }
        Relationships: [
          {
            foreignKeyName: "audit_logs_team_member_id_fkey"
            columns: ["team_member_id"]
            isOneToOne: false
            referencedRelation: "team_members"
            referencedColumns: ["id"]
          },
        ]
      }
      bank_transactions: {
        Row: {
          account_id: string | null
          amount: number
          created_at: string
          description: string
          id: string
          is_reconciled: boolean
          reconciled_at: string | null
          reference_number: string | null
          transaction_date: string
          transaction_type: string
          updated_at: string
          user_id: string
        }
        Insert: {
          account_id?: string | null
          amount: number
          created_at?: string
          description: string
          id?: string
          is_reconciled?: boolean
          reconciled_at?: string | null
          reference_number?: string | null
          transaction_date: string
          transaction_type: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_id?: string | null
          amount?: number
          created_at?: string
          description?: string
          id?: string
          is_reconciled?: boolean
          reconciled_at?: string | null
          reference_number?: string | null
          transaction_date?: string
          transaction_type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "bank_transactions_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "chart_of_accounts"
            referencedColumns: ["id"]
          },
        ]
      }
      benefits: {
        Row: {
          benefit_name: string
          benefit_type: string
          cost_employee: number
          cost_employer: number
          created_at: string
          deduction_frequency: string
          description: string | null
          id: string
          is_active: boolean
          provider: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          benefit_name: string
          benefit_type: string
          cost_employee?: number
          cost_employer?: number
          created_at?: string
          deduction_frequency?: string
          description?: string | null
          id?: string
          is_active?: boolean
          provider?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          benefit_name?: string
          benefit_type?: string
          cost_employee?: number
          cost_employer?: number
          created_at?: string
          deduction_frequency?: string
          description?: string | null
          id?: string
          is_active?: boolean
          provider?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      bills: {
        Row: {
          amount: number
          bill_number: string | null
          category_id: string | null
          created_at: string
          due_date: string
          id: string
          notes: string | null
          status: string
          updated_at: string
          user_id: string
          vendor_name: string
        }
        Insert: {
          amount: number
          bill_number?: string | null
          category_id?: string | null
          created_at?: string
          due_date: string
          id?: string
          notes?: string | null
          status?: string
          updated_at?: string
          user_id: string
          vendor_name: string
        }
        Update: {
          amount?: number
          bill_number?: string | null
          category_id?: string | null
          created_at?: string
          due_date?: string
          id?: string
          notes?: string | null
          status?: string
          updated_at?: string
          user_id?: string
          vendor_name?: string
        }
        Relationships: [
          {
            foreignKeyName: "bills_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      categories: {
        Row: {
          color: string | null
          created_at: string | null
          icon: string | null
          id: string
          name: string
          type: string
          user_id: string
        }
        Insert: {
          color?: string | null
          created_at?: string | null
          icon?: string | null
          id?: string
          name: string
          type: string
          user_id: string
        }
        Update: {
          color?: string | null
          created_at?: string | null
          icon?: string | null
          id?: string
          name?: string
          type?: string
          user_id?: string
        }
        Relationships: []
      }
      business_members: {
        Row: {
          business_id: string
          client_toggles: Json
          created_at: string
          is_lead_accountant: boolean
          role: string
          user_id: string
        }
        Insert: {
          business_id: string
          client_toggles?: Json
          created_at?: string
          is_lead_accountant?: boolean
          role: string
          user_id: string
        }
        Update: {
          business_id?: string
          client_toggles?: Json
          created_at?: string
          is_lead_accountant?: boolean
          role?: string
          user_id?: string
        }
        Relationships: []
      }
      businesses: {
        Row: {
          accounting_method: string
          archived_at: string | null
          books_start_date: string | null
          business_type: string | null
          client_id: string | null
          created_at: string
          currency: string
          fiscal_year_start_month: number
          id: string
          is_default: boolean
          legal_name: string | null
          lock_date: string | null
          name: string
          owner_user_id: string
          updated_at: string
        }
        Insert: {
          accounting_method?: string
          archived_at?: string | null
          books_start_date?: string | null
          business_type?: string | null
          client_id?: string | null
          created_at?: string
          currency?: string
          fiscal_year_start_month?: number
          id?: string
          is_default?: boolean
          legal_name?: string | null
          lock_date?: string | null
          name: string
          owner_user_id: string
          updated_at?: string
        }
        Update: {
          accounting_method?: string
          archived_at?: string | null
          books_start_date?: string | null
          business_type?: string | null
          client_id?: string | null
          created_at?: string
          currency?: string
          fiscal_year_start_month?: number
          id?: string
          is_default?: boolean
          legal_name?: string | null
          lock_date?: string | null
          name?: string
          owner_user_id?: string
          updated_at?: string
        }
        Relationships: []
      }
      quickstart_settings: {
        Row: {
          id: boolean
          updated_at: string
          video_description: string
          video_thumbnail_url: string | null
          video_title: string
          video_url: string | null
          welcome_heading: string
          welcome_intro: string
        }
        Insert: {
          id?: boolean
          updated_at?: string
          video_description?: string
          video_thumbnail_url?: string | null
          video_title: string
          video_url?: string | null
          welcome_heading: string
          welcome_intro?: string
        }
        Update: {
          id?: boolean
          updated_at?: string
          video_description?: string
          video_thumbnail_url?: string | null
          video_title?: string
          video_url?: string | null
          welcome_heading?: string
          welcome_intro?: string
        }
        Relationships: []
      }
      onboarding_steps: {
        Row: {
          action_label: string | null
          action_path: string | null
          body: string
          checklist: Json
          completion_hint: string
          completion_rule: string
          created_at: string
          display_order: number
          id: string
          instructions: Json
          is_builtin: boolean
          is_published: boolean
          step_key: string
          summary: string
          title: string
          updated_at: string
        }
        Insert: {
          action_label?: string | null
          action_path?: string | null
          body?: string
          checklist?: Json
          completion_hint?: string
          completion_rule?: string
          created_at?: string
          display_order?: number
          id?: string
          instructions?: Json
          is_builtin?: boolean
          is_published?: boolean
          step_key: string
          summary?: string
          title: string
          updated_at?: string
        }
        Update: {
          action_label?: string | null
          action_path?: string | null
          body?: string
          checklist?: Json
          completion_hint?: string
          completion_rule?: string
          created_at?: string
          display_order?: number
          id?: string
          instructions?: Json
          is_builtin?: boolean
          is_published?: boolean
          step_key?: string
          summary?: string
          title?: string
          updated_at?: string
        }
        Relationships: []
      }
      quickstart_tutorials: {
        Row: {
          category: string
          created_at: string
          description: string
          display_order: number
          duration_seconds: number | null
          id: string
          is_published: boolean
          thumbnail_url: string | null
          title: string
          updated_at: string
          video_url: string
        }
        Insert: {
          category: string
          created_at?: string
          description?: string
          display_order?: number
          duration_seconds?: number | null
          id?: string
          is_published?: boolean
          thumbnail_url?: string | null
          title: string
          updated_at?: string
          video_url: string
        }
        Update: {
          category?: string
          created_at?: string
          description?: string
          display_order?: number
          duration_seconds?: number | null
          id?: string
          is_published?: boolean
          thumbnail_url?: string | null
          title?: string
          updated_at?: string
          video_url?: string
        }
        Relationships: []
      }
      onboarding_progress: {
        Row: {
          checked_items: string[]
          completed_at: string | null
          completed_via: string | null
          created_at: string
          firm_id: string
          id: string
          step_id: string
          updated_at: string
          user_id: string
          video_percent: number
        }
        Insert: {
          checked_items?: string[]
          completed_at?: string | null
          completed_via?: string | null
          created_at?: string
          firm_id: string
          id?: string
          step_id: string
          updated_at?: string
          user_id: string
          video_percent?: number
        }
        Update: {
          checked_items?: string[]
          completed_at?: string | null
          completed_via?: string | null
          created_at?: string
          firm_id?: string
          id?: string
          step_id?: string
          updated_at?: string
          user_id?: string
          video_percent?: number
        }
        Relationships: []
      }
      coa_report_groups: {
        Row: { account_class: string; key: string; label: string; section: string; sort: number; statement: string }
        Insert: { account_class: string; key: string; label: string; section: string; sort: number; statement: string }
        Update: { account_class?: string; key?: string; label?: string; section?: string; sort?: number; statement?: string }
        Relationships: []
      }
      coa_template_accounts: {
        Row: {
          account_class: string; account_number: string; account_type: string; cash_flow_activity: string
          detail_type: string; name: string; report_group: string; system_key: string | null; tax_line: string | null; template: string
        }
        Insert: {
          account_class: string; account_number: string; account_type: string; cash_flow_activity: string
          detail_type: string; name: string; report_group: string; system_key?: string | null; tax_line?: string | null; template: string
        }
        Update: {
          account_class?: string; account_number?: string; account_type?: string; cash_flow_activity?: string
          detail_type?: string; name?: string; report_group?: string; system_key?: string | null; tax_line?: string | null; template?: string
        }
        Relationships: []
      }
      chart_of_accounts: {
        Row: {
          account_class: string | null
          account_number: string | null
          archived_at: string | null
          business_id: string
          is_system: boolean
          normal_balance: string | null
          parent_id: string | null
          system_key: string | null
          report_group: string | null
          cash_flow_activity: string | null
          is_bank_account: boolean
          tax_line: string | null
          account_type: string
          action_type: string
          bank_balance: number | null
          created_at: string
          detail_type: string
          id: string
          is_active: boolean
          name: string
          quickbooks_balance: number
          updated_at: string
          user_id: string
        }
        Insert: {
          account_class?: string | null
          account_number?: string | null
          archived_at?: string | null
          business_id?: string
          is_system?: boolean
          parent_id?: string | null
          system_key?: string | null
          report_group?: string | null
          cash_flow_activity?: string | null
          is_bank_account?: boolean
          tax_line?: string | null
          account_type: string
          action_type?: string
          bank_balance?: number | null
          created_at?: string
          detail_type: string
          id?: string
          is_active?: boolean
          name: string
          quickbooks_balance?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          account_class?: string | null
          account_number?: string | null
          archived_at?: string | null
          business_id?: string
          is_system?: boolean
          parent_id?: string | null
          system_key?: string | null
          report_group?: string | null
          cash_flow_activity?: string | null
          is_bank_account?: boolean
          tax_line?: string | null
          account_type?: string
          action_type?: string
          bank_balance?: number | null
          created_at?: string
          detail_type?: string
          id?: string
          is_active?: boolean
          name?: string
          quickbooks_balance?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      client_bank_accounts: {
        Row: {
          account_name: string
          account_number_last4: string | null
          account_type: string | null
          balance: number | null
          client_id: string
          created_at: string
          id: string
          institution_name: string
          ledger_account_id: string | null
          last_synced: string | null
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          account_name: string
          account_number_last4?: string | null
          account_type?: string | null
          balance?: number | null
          client_id: string
          created_at?: string
          id?: string
          institution_name: string
          ledger_account_id?: string | null
          last_synced?: string | null
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          account_name?: string
          account_number_last4?: string | null
          account_type?: string | null
          balance?: number | null
          client_id?: string
          created_at?: string
          id?: string
          institution_name?: string
          ledger_account_id?: string | null
          last_synced?: string | null
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "client_bank_accounts_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      client_invitations: {
        Row: {
          client_email: string
          client_name: string
          client_user_id: string | null
          created_at: string
          expires_at: string | null
          firm_id: string
          id: string
          invite_token: string | null
          inviter_business_name: string | null
          message: string | null
          responded_at: string | null
          sent_at: string
          status: string
          updated_at: string
          used_at: string | null
          user_id: string
        }
        Insert: {
          client_email: string
          client_name: string
          client_user_id?: string | null
          created_at?: string
          expires_at?: string | null
          firm_id: string
          id?: string
          invite_token?: string | null
          inviter_business_name?: string | null
          message?: string | null
          responded_at?: string | null
          sent_at?: string
          status?: string
          updated_at?: string
          used_at?: string | null
          user_id: string
        }
        Update: {
          client_email?: string
          client_name?: string
          client_user_id?: string | null
          created_at?: string
          expires_at?: string | null
          firm_id?: string
          id?: string
          invite_token?: string | null
          inviter_business_name?: string | null
          message?: string | null
          responded_at?: string | null
          sent_at?: string
          status?: string
          updated_at?: string
          used_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      client_recommendations: {
        Row: {
          client_id: string | null
          converted_at: string | null
          created_at: string
          id: string
          recommendation_id: string | null
          sent_at: string
          status: string
          user_id: string
        }
        Insert: {
          client_id?: string | null
          converted_at?: string | null
          created_at?: string
          id?: string
          recommendation_id?: string | null
          sent_at?: string
          status?: string
          user_id: string
        }
        Update: {
          client_id?: string | null
          converted_at?: string | null
          created_at?: string
          id?: string
          recommendation_id?: string | null
          sent_at?: string
          status?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "client_recommendations_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "client_recommendations_recommendation_id_fkey"
            columns: ["recommendation_id"]
            isOneToOne: false
            referencedRelation: "product_recommendations"
            referencedColumns: ["id"]
          },
        ]
      }
      client_subscriptions: {
        Row: {
          service_package_id: string | null
          billing_type: string
          hourly_rate: number | null
          description: string | null
          recurring_invoice_id: string | null
          billing_cycle: string
          client_id: string | null
          created_at: string
          id: string
          next_billing_date: string
          plan_name: string
          price: number
          start_date: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          service_package_id?: string | null
          billing_type?: string
          hourly_rate?: number | null
          description?: string | null
          recurring_invoice_id?: string | null
          billing_cycle?: string
          client_id?: string | null
          created_at?: string
          id?: string
          next_billing_date: string
          plan_name: string
          price?: number
          start_date?: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          service_package_id?: string | null
          billing_type?: string
          hourly_rate?: number | null
          description?: string | null
          recurring_invoice_id?: string | null
          billing_cycle?: string
          client_id?: string | null
          created_at?: string
          id?: string
          next_billing_date?: string
          plan_name?: string
          price?: number
          start_date?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "client_subscriptions_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      client_statement_imports: {
        Row: {
          client_id: string
          created_at: string
          duplicate_count: number
          file_name: string
          id: string
          imported_by: string | null
          imported_count: number
          period_end: string | null
          period_start: string | null
          row_count: number
          sheet_name: string | null
          user_id: string
        }
        Insert: {
          client_id: string
          created_at?: string
          duplicate_count?: number
          file_name: string
          id?: string
          imported_by?: string | null
          imported_count?: number
          period_end?: string | null
          period_start?: string | null
          row_count?: number
          sheet_name?: string | null
          user_id?: string
        }
        Update: {
          client_id?: string
          created_at?: string
          duplicate_count?: number
          file_name?: string
          id?: string
          imported_by?: string | null
          imported_count?: number
          period_end?: string | null
          period_start?: string | null
          row_count?: number
          sheet_name?: string | null
          user_id?: string
        }
        Relationships: []
      }
      client_statement_transactions: {
        Row: {
          amount: number
          category: string
          client_id: string
          created_at: string
          description: string
          direction: string
          fingerprint: string
          id: string
          import_id: string | null
          notes: string
          txn_date: string
          type: string
          updated_at: string
          user_id: string
          bank_account_id: string | null
          business_id: string | null
          payee: string | null
          status: string
          account_id: string | null
          suggested_account_id: string | null
          suggestion_source: string | null
          suggestion_confidence: number | null
          split: Json | null
          journal_entry_id: string | null
          reviewed_by: string | null
          reviewed_at: string | null
          exclude_reason: string | null
        }
        Insert: {
          amount: number
          category: string
          client_id: string
          created_at?: string
          description: string
          direction: string
          fingerprint: string
          id?: string
          import_id?: string | null
          notes?: string
          txn_date: string
          type: string
          updated_at?: string
          user_id?: string
          bank_account_id?: string | null
          business_id?: string | null
          payee?: string | null
          status?: string
          account_id?: string | null
          suggested_account_id?: string | null
          suggestion_source?: string | null
          suggestion_confidence?: number | null
          split?: Json | null
          journal_entry_id?: string | null
          reviewed_by?: string | null
          reviewed_at?: string | null
          exclude_reason?: string | null
        }
        Update: {
          amount?: number
          category?: string
          client_id?: string
          created_at?: string
          description?: string
          direction?: string
          fingerprint?: string
          id?: string
          import_id?: string | null
          notes?: string
          txn_date?: string
          type?: string
          updated_at?: string
          user_id?: string
          bank_account_id?: string | null
          business_id?: string | null
          payee?: string | null
          status?: string
          account_id?: string | null
          suggested_account_id?: string | null
          suggestion_source?: string | null
          suggestion_confidence?: number | null
          split?: Json | null
          journal_entry_id?: string | null
          reviewed_by?: string | null
          reviewed_at?: string | null
          exclude_reason?: string | null
        }
        Relationships: []
      }
      invoice_refunds: {
        Row: {
          id: string
          invoice_id: string
          payment_id: string | null
          user_id: string
          refund_date: string
          amount: number
          account_id: string
          method: string | null
          reference: string | null
          notes: string | null
          voided_at: string | null
          void_reason: string | null
          voided_by: string | null
          created_by: string | null
          created_at: string
        }
        Insert: { [key: string]: never }
        Update: { [key: string]: never }
        Relationships: []
      }
      recurring_invoice_runs: {
        Row: {
          id: string
          recurring_invoice_id: string
          user_id: string
          period_start: string
          invoice_id: string | null
          created_at: string
        }
        Insert: { [key: string]: never }
        Update: { [key: string]: never }
        Relationships: []
      }
      service_packages: {
        Row: {
          id: string
          user_id: string
          name: string
          description: string | null
          billing_type: string
          price: number
          hourly_rate: number | null
          billing_cycle: string
          income_account_id: string | null
          is_active: boolean
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          user_id: string
          name: string
          description?: string | null
          billing_type?: string
          price?: number
          hourly_rate?: number | null
          billing_cycle?: string
          income_account_id?: string | null
          is_active?: boolean
        }
        Update: {
          name?: string
          description?: string | null
          billing_type?: string
          price?: number
          hourly_rate?: number | null
          billing_cycle?: string
          income_account_id?: string | null
          is_active?: boolean
        }
        Relationships: []
      }
      bank_reconciliations: {
        Row: {
          id: string
          business_id: string
          account_id: string
          period_start: string | null
          period_end: string
          statement_beginning_balance: number
          statement_ending_balance: number
          status: string
          adjustment_entry_id: string | null
          adjustment_reason: string | null
          completed_by: string | null
          completed_at: string | null
          created_by: string | null
          created_at: string
          updated_at: string
        }
        Insert: { [key: string]: never }
        Update: { [key: string]: never }
        Relationships: []
      }
      reconciliation_cleared_lines: {
        Row: {
          reconciliation_id: string
          journal_line_id: string
          business_id: string
          cleared_by: string | null
          cleared_at: string
        }
        Insert: { [key: string]: never }
        Update: { [key: string]: never }
        Relationships: []
      }
      bank_rules: {
        Row: {
          id: string
          business_id: string
          name: string
          match_field: string
          match_type: string
          match_text: string
          direction: string
          amount_min: number | null
          amount_max: number | null
          account_id: string
          set_payee: string | null
          priority: number
          is_active: boolean
          created_by: string | null
          created_at: string
          updated_at: string
        }
        Insert: {
          id?: string
          business_id: string
          name: string
          match_field?: string
          match_type?: string
          match_text: string
          direction?: string
          amount_min?: number | null
          amount_max?: number | null
          account_id: string
          set_payee?: string | null
          priority?: number
          is_active?: boolean
          created_by?: string | null
          created_at?: string
          updated_at?: string
        }
        Update: {
          id?: string
          business_id?: string
          name?: string
          match_field?: string
          match_type?: string
          match_text?: string
          direction?: string
          amount_min?: number | null
          amount_max?: number | null
          account_id?: string
          set_payee?: string | null
          priority?: number
          is_active?: boolean
          created_by?: string | null
          created_at?: string
          updated_at?: string
        }
        Relationships: []
      }
      clients: {
        Row: {
          address: string | null
          assigned_staff_id: string | null
          business_name: string | null
          client_name: string
          client_number: string | null
          client_type: string | null
          contact_name: string | null
          created_at: string
          email: string | null
          external_ref: string | null
          id: string
          lead_accountant: string | null
          notes: string | null
          phone: string | null
          portal_user_id: string | null
          service_type: string | null
          status: string
          tax_id: string | null
          tax_prep_status: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          address?: string | null
          assigned_staff_id?: string | null
          business_name?: string | null
          client_name: string
          client_type?: string | null
          client_number?: string | null
          contact_name?: string | null
          created_at?: string
          email?: string | null
          external_ref?: string | null
          id?: string
          lead_accountant?: string | null
          notes?: string | null
          phone?: string | null
          portal_user_id?: string | null
          service_type?: string | null
          status?: string
          tax_id?: string | null
          tax_prep_status?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          address?: string | null
          assigned_staff_id?: string | null
          business_name?: string | null
          client_name?: string
          client_type?: string | null
          client_number?: string | null
          contact_name?: string | null
          created_at?: string
          email?: string | null
          external_ref?: string | null
          id?: string
          lead_accountant?: string | null
          notes?: string | null
          phone?: string | null
          portal_user_id?: string | null
          service_type?: string | null
          status?: string
          tax_id?: string | null
          tax_prep_status?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      contractor_invoices: {
        Row: {
          contractor_id: string
          created_at: string
          description: string | null
          due_date: string
          flat_amount: number | null
          hourly_rate: number | null
          hours_worked: number | null
          id: string
          invoice_date: string
          invoice_number: string
          notes: string | null
          paid_at: string | null
          status: string
          subtotal: number
          total: number
          updated_at: string
          user_id: string
        }
        Insert: {
          contractor_id: string
          created_at?: string
          description?: string | null
          due_date: string
          flat_amount?: number | null
          hourly_rate?: number | null
          hours_worked?: number | null
          id?: string
          invoice_date?: string
          invoice_number: string
          notes?: string | null
          paid_at?: string | null
          status?: string
          subtotal?: number
          total?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          contractor_id?: string
          created_at?: string
          description?: string | null
          due_date?: string
          flat_amount?: number | null
          hourly_rate?: number | null
          hours_worked?: number | null
          id?: string
          invoice_date?: string
          invoice_number?: string
          notes?: string | null
          paid_at?: string | null
          status?: string
          subtotal?: number
          total?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "contractor_invoices_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "contractor_invoices_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors_safe"
            referencedColumns: ["id"]
          },
        ]
      }
      contractor_payments: {
        Row: {
          amount: number
          contractor_id: string
          created_at: string
          description: string | null
          id: string
          is_1099_generated: boolean
          payment_date: string
          tax_year: number
          updated_at: string
          user_id: string
        }
        Insert: {
          amount?: number
          contractor_id: string
          created_at?: string
          description?: string | null
          id?: string
          is_1099_generated?: boolean
          payment_date: string
          tax_year: number
          updated_at?: string
          user_id: string
        }
        Update: {
          amount?: number
          contractor_id?: string
          created_at?: string
          description?: string | null
          id?: string
          is_1099_generated?: boolean
          payment_date?: string
          tax_year?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "contractor_payments_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "contractor_payments_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors_safe"
            referencedColumns: ["id"]
          },
        ]
      }
      contractor_rates: {
        Row: {
          contractor_id: string
          created_at: string
          description: string | null
          id: string
          is_default: boolean | null
          rate: number
          rate_type: string
          updated_at: string
          user_id: string
        }
        Insert: {
          contractor_id: string
          created_at?: string
          description?: string | null
          id?: string
          is_default?: boolean | null
          rate?: number
          rate_type?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          contractor_id?: string
          created_at?: string
          description?: string | null
          id?: string
          is_default?: boolean | null
          rate?: number
          rate_type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "contractor_rates_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "contractor_rates_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors_safe"
            referencedColumns: ["id"]
          },
        ]
      }
      contractors: {
        Row: {
          address: string | null
          business_name: string | null
          city: string | null
          created_at: string
          email: string | null
          first_name: string
          id: string
          last_name: string
          payment_terms: string | null
          phone: string | null
          rate: number
          state: string | null
          status: string
          tax_id: string | null
          updated_at: string
          user_id: string
          zip_code: string | null
        }
        Insert: {
          address?: string | null
          business_name?: string | null
          city?: string | null
          created_at?: string
          email?: string | null
          first_name: string
          id?: string
          last_name: string
          payment_terms?: string | null
          phone?: string | null
          rate?: number
          state?: string | null
          status?: string
          tax_id?: string | null
          updated_at?: string
          user_id: string
          zip_code?: string | null
        }
        Update: {
          address?: string | null
          business_name?: string | null
          city?: string | null
          created_at?: string
          email?: string | null
          first_name?: string
          id?: string
          last_name?: string
          payment_terms?: string | null
          phone?: string | null
          rate?: number
          state?: string | null
          status?: string
          tax_id?: string | null
          updated_at?: string
          user_id?: string
          zip_code?: string | null
        }
        Relationships: []
      }
      document_reminders: {
        Row: {
          client_id: string | null
          created_at: string
          description: string | null
          document_type: string
          due_date: string
          file_url: string | null
          id: string
          reminder_sent_at: string | null
          status: string
          title: string
          updated_at: string
          user_id: string
        }
        Insert: {
          client_id?: string | null
          created_at?: string
          description?: string | null
          document_type: string
          due_date: string
          file_url?: string | null
          id?: string
          reminder_sent_at?: string | null
          status?: string
          title: string
          updated_at?: string
          user_id: string
        }
        Update: {
          client_id?: string | null
          created_at?: string
          description?: string | null
          document_type?: string
          due_date?: string
          file_url?: string | null
          id?: string
          reminder_sent_at?: string | null
          status?: string
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "document_reminders_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      documents: {
        Row: {
          client_id: string | null
          created_at: string
          description: string | null
          document_type: string | null
          file_name: string
          file_path: string
          file_size: number | null
          file_type: string | null
          id: string
          status: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          client_id?: string | null
          created_at?: string
          description?: string | null
          document_type?: string | null
          file_name: string
          file_path: string
          file_size?: number | null
          file_type?: string | null
          id?: string
          status?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          client_id?: string | null
          created_at?: string
          description?: string | null
          document_type?: string | null
          file_name?: string
          file_path?: string
          file_size?: number | null
          file_type?: string | null
          id?: string
          status?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "documents_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      employee_benefits: {
        Row: {
          benefit_id: string
          created_at: string
          employee_id: string
          enrollment_date: string
          id: string
          updated_at: string
        }
        Insert: {
          benefit_id: string
          created_at?: string
          employee_id: string
          enrollment_date: string
          id?: string
          updated_at?: string
        }
        Update: {
          benefit_id?: string
          created_at?: string
          employee_id?: string
          enrollment_date?: string
          id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "employee_benefits_benefit_id_fkey"
            columns: ["benefit_id"]
            isOneToOne: false
            referencedRelation: "benefits"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "employee_benefits_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
        ]
      }
      employee_pay_config: {
        Row: {
          additional_federal_withholding: number | null
          additional_state_withholding: number | null
          allowances: number | null
          bonuses: number | null
          created_at: string
          employee_id: string
          federal_filing_status: string | null
          id: string
          overtime_rate: number | null
          pay_schedule_id: string | null
          post_tax_deductions: number | null
          pre_tax_deductions: number | null
          reimbursements: number | null
          state_filing_status: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          additional_federal_withholding?: number | null
          additional_state_withholding?: number | null
          allowances?: number | null
          bonuses?: number | null
          created_at?: string
          employee_id: string
          federal_filing_status?: string | null
          id?: string
          overtime_rate?: number | null
          pay_schedule_id?: string | null
          post_tax_deductions?: number | null
          pre_tax_deductions?: number | null
          reimbursements?: number | null
          state_filing_status?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          additional_federal_withholding?: number | null
          additional_state_withholding?: number | null
          allowances?: number | null
          bonuses?: number | null
          created_at?: string
          employee_id?: string
          federal_filing_status?: string | null
          id?: string
          overtime_rate?: number | null
          pay_schedule_id?: string | null
          post_tax_deductions?: number | null
          pre_tax_deductions?: number | null
          reimbursements?: number | null
          state_filing_status?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "employee_pay_config_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: true
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "employee_pay_config_pay_schedule_id_fkey"
            columns: ["pay_schedule_id"]
            isOneToOne: false
            referencedRelation: "pay_schedules"
            referencedColumns: ["id"]
          },
        ]
      }
      employees: {
        Row: {
          address: string | null
          city: string | null
          created_at: string
          email: string | null
          first_name: string
          hire_date: string | null
          id: string
          last_name: string
          pay_rate: number
          pay_type: string
          phone: string | null
          state: string | null
          status: string
          target_utilization: number | null
          tax_withholding_allowances: number
          updated_at: string
          user_id: string
          zip_code: string | null
        }
        Insert: {
          address?: string | null
          city?: string | null
          created_at?: string
          email?: string | null
          first_name: string
          hire_date?: string | null
          id?: string
          last_name: string
          pay_rate?: number
          pay_type?: string
          phone?: string | null
          state?: string | null
          status?: string
          target_utilization?: number | null
          tax_withholding_allowances?: number
          updated_at?: string
          user_id: string
          zip_code?: string | null
        }
        Update: {
          address?: string | null
          city?: string | null
          created_at?: string
          email?: string | null
          first_name?: string
          hire_date?: string | null
          id?: string
          last_name?: string
          pay_rate?: number
          pay_type?: string
          phone?: string | null
          state?: string | null
          status?: string
          target_utilization?: number | null
          tax_withholding_allowances?: number
          updated_at?: string
          user_id?: string
          zip_code?: string | null
        }
        Relationships: []
      }
      financial_goals: {
        Row: {
          category: string
          created_at: string
          current_amount: number
          description: string | null
          due_date: string
          id: string
          name: string
          start_date: string
          status: string
          target_amount: number
          updated_at: string
          user_id: string
        }
        Insert: {
          category: string
          created_at?: string
          current_amount?: number
          description?: string | null
          due_date: string
          id?: string
          name: string
          start_date: string
          status?: string
          target_amount?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          category?: string
          created_at?: string
          current_amount?: number
          description?: string | null
          due_date?: string
          id?: string
          name?: string
          start_date?: string
          status?: string
          target_amount?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      generated_1099s: {
        Row: {
          contractor_id: string
          created_at: string
          federal_tax_withheld: number | null
          generated_at: string
          id: string
          payer_address: string | null
          payer_city: string | null
          payer_name: string | null
          payer_state: string | null
          payer_tin: string | null
          payer_zip: string | null
          pdf_url: string | null
          sent_at: string | null
          state_income: number | null
          state_payer_number: string | null
          state_tax_withheld: number | null
          status: string | null
          tax_year: number
          total_compensation: number
          updated_at: string
          user_id: string
        }
        Insert: {
          contractor_id: string
          created_at?: string
          federal_tax_withheld?: number | null
          generated_at?: string
          id?: string
          payer_address?: string | null
          payer_city?: string | null
          payer_name?: string | null
          payer_state?: string | null
          payer_tin?: string | null
          payer_zip?: string | null
          pdf_url?: string | null
          sent_at?: string | null
          state_income?: number | null
          state_payer_number?: string | null
          state_tax_withheld?: number | null
          status?: string | null
          tax_year: number
          total_compensation?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          contractor_id?: string
          created_at?: string
          federal_tax_withheld?: number | null
          generated_at?: string
          id?: string
          payer_address?: string | null
          payer_city?: string | null
          payer_name?: string | null
          payer_state?: string | null
          payer_tin?: string | null
          payer_zip?: string | null
          pdf_url?: string | null
          sent_at?: string | null
          state_income?: number | null
          state_payer_number?: string | null
          state_tax_withheld?: number | null
          status?: string | null
          tax_year?: number
          total_compensation?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "generated_1099s_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "generated_1099s_contractor_id_fkey"
            columns: ["contractor_id"]
            isOneToOne: false
            referencedRelation: "contractors_safe"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_line_items: {
        Row: {
          income_account_id: string | null
          service_package_id: string | null
          position: number | null
          created_at: string | null
          description: string
          id: string
          invoice_id: string
          quantity: number
          rate: number
        }
        Insert: {
          income_account_id?: string | null
          service_package_id?: string | null
          position?: number | null
          created_at?: string | null
          description: string
          id?: string
          invoice_id: string
          quantity?: number
          rate?: number
        }
        Update: {
          income_account_id?: string | null
          service_package_id?: string | null
          position?: number | null
          created_at?: string | null
          description?: string
          id?: string
          invoice_id?: string
          quantity?: number
          rate?: number
        }
        Relationships: [
          {
            foreignKeyName: "invoice_line_items_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_payments: {
        Row: {
          reference: string | null
          deposit_account_id: string | null
          voided_at: string | null
          void_reason: string | null
          voided_by: string | null
          created_by: string | null
          amount: number
          created_at: string
          id: string
          invoice_id: string
          notes: string | null
          payment_date: string
          payment_method: string
          updated_at: string
          user_id: string
        }
        Insert: {
          reference?: string | null
          deposit_account_id?: string | null
          voided_at?: string | null
          void_reason?: string | null
          voided_by?: string | null
          created_by?: string | null
          amount: number
          created_at?: string
          id?: string
          invoice_id: string
          notes?: string | null
          payment_date?: string
          payment_method?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          reference?: string | null
          deposit_account_id?: string | null
          voided_at?: string | null
          void_reason?: string | null
          voided_by?: string | null
          created_by?: string | null
          amount?: number
          created_at?: string
          id?: string
          invoice_id?: string
          notes?: string | null
          payment_date?: string
          payment_method?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoice_payments_invoice_id_fkey"
            columns: ["invoice_id"]
            isOneToOne: false
            referencedRelation: "invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      invoice_templates: {
        Row: {
          business_address: string | null
          business_email: string | null
          business_name: string | null
          business_phone: string | null
          created_at: string | null
          font_family: string | null
          id: string
          is_default: boolean | null
          logo_url: string | null
          name: string
          primary_color: string | null
          secondary_color: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          business_address?: string | null
          business_email?: string | null
          business_name?: string | null
          business_phone?: string | null
          created_at?: string | null
          font_family?: string | null
          id?: string
          is_default?: boolean | null
          logo_url?: string | null
          name: string
          primary_color?: string | null
          secondary_color?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          business_address?: string | null
          business_email?: string | null
          business_name?: string | null
          business_phone?: string | null
          created_at?: string | null
          font_family?: string | null
          id?: string
          is_default?: boolean | null
          logo_url?: string | null
          name?: string
          primary_color?: string | null
          secondary_color?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: []
      }
      invoices: {
        Row: {
          client_id: string | null
          discount: number
          sent_at: string | null
          voided_at: string | null
          void_reason: string | null
          created_by: string | null
          recurring_invoice_id: string | null
          amount: number
          amount_paid: number | null
          client_email: string | null
          client_name: string
          client_user_id: string | null
          created_at: string | null
          due_date: string
          id: string
          invoice_number: string
          issue_date: string
          notes: string | null
          reference: string | null
          status: string
          subtotal: number | null
          tax: number | null
          tax_name: string | null
          tax_rate: number | null
          tax_rate_id: string | null
          template_id: string | null
          terms: string | null
          updated_at: string | null
          user_id: string
        }
        Insert: {
          client_id?: string | null
          discount?: number
          sent_at?: string | null
          voided_at?: string | null
          void_reason?: string | null
          created_by?: string | null
          recurring_invoice_id?: string | null
          amount: number
          amount_paid?: number | null
          client_email?: string | null
          client_name: string
          client_user_id?: string | null
          created_at?: string | null
          due_date: string
          id?: string
          invoice_number: string
          issue_date?: string
          notes?: string | null
          reference?: string | null
          status?: string
          subtotal?: number | null
          tax?: number | null
          tax_name?: string | null
          tax_rate?: number | null
          tax_rate_id?: string | null
          template_id?: string | null
          terms?: string | null
          updated_at?: string | null
          user_id: string
        }
        Update: {
          client_id?: string | null
          discount?: number
          sent_at?: string | null
          voided_at?: string | null
          void_reason?: string | null
          created_by?: string | null
          recurring_invoice_id?: string | null
          amount?: number
          amount_paid?: number | null
          client_email?: string | null
          client_name?: string
          client_user_id?: string | null
          created_at?: string | null
          due_date?: string
          id?: string
          invoice_number?: string
          issue_date?: string
          notes?: string | null
          reference?: string | null
          status?: string
          subtotal?: number | null
          tax?: number | null
          tax_name?: string | null
          tax_rate?: number | null
          tax_rate_id?: string | null
          template_id?: string | null
          terms?: string | null
          updated_at?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "invoices_tax_rate_id_fkey"
            columns: ["tax_rate_id"]
            isOneToOne: false
            referencedRelation: "tax_rates"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "invoices_template_id_fkey"
            columns: ["template_id"]
            isOneToOne: false
            referencedRelation: "invoice_templates"
            referencedColumns: ["id"]
          },
        ]
      }
      journal_entries: {
        Row: {
          business_id: string
          created_by: string | null
          entry_seq: number | null
          idempotency_key: string | null
          is_legacy: boolean
          posted_at: string | null
          posted_by: string | null
          reverses_entry_id: string | null
          void_reason: string | null
          voided_at: string | null
          voided_by_entry_id: string | null
          created_at: string
          description: string | null
          entry_date: string
          entry_number: string
          id: string
          reference: string | null
          source_id: string | null
          source_type: string | null
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          business_id?: string
          created_by?: string | null
          entry_seq?: number | null
          idempotency_key?: string | null
          is_legacy?: boolean
          posted_at?: string | null
          posted_by?: string | null
          reverses_entry_id?: string | null
          void_reason?: string | null
          voided_at?: string | null
          voided_by_entry_id?: string | null
          created_at?: string
          description?: string | null
          entry_date?: string
          entry_number: string
          id?: string
          reference?: string | null
          source_id?: string | null
          source_type?: string | null
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          business_id?: string
          created_by?: string | null
          entry_seq?: number | null
          idempotency_key?: string | null
          is_legacy?: boolean
          posted_at?: string | null
          posted_by?: string | null
          reverses_entry_id?: string | null
          void_reason?: string | null
          voided_at?: string | null
          voided_by_entry_id?: string | null
          created_at?: string
          description?: string | null
          entry_date?: string
          entry_number?: string
          id?: string
          reference?: string | null
          source_id?: string | null
          source_type?: string | null
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      journal_entry_lines: {
        Row: {
          business_id: string
          line_no: number | null
          account_id: string
          created_at: string
          credit: number
          debit: number
          description: string | null
          id: string
          journal_entry_id: string
        }
        Insert: {
          business_id?: string
          line_no?: number | null
          account_id: string
          created_at?: string
          credit?: number
          debit?: number
          description?: string | null
          id?: string
          journal_entry_id: string
        }
        Update: {
          business_id?: string
          line_no?: number | null
          account_id?: string
          created_at?: string
          credit?: number
          debit?: number
          description?: string | null
          id?: string
          journal_entry_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "journal_entry_lines_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "chart_of_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "journal_entry_lines_journal_entry_id_fkey"
            columns: ["journal_entry_id"]
            isOneToOne: false
            referencedRelation: "journal_entries"
            referencedColumns: ["id"]
          },
        ]
      }
      module_access: {
        Row: {
          can_delete: boolean
          can_edit: boolean
          can_view: boolean
          created_at: string
          id: string
          module_name: string
          team_member_id: string
          updated_at: string
        }
        Insert: {
          can_delete?: boolean
          can_edit?: boolean
          can_view?: boolean
          created_at?: string
          id?: string
          module_name: string
          team_member_id: string
          updated_at?: string
        }
        Update: {
          can_delete?: boolean
          can_edit?: boolean
          can_view?: boolean
          created_at?: string
          id?: string
          module_name?: string
          team_member_id?: string
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "module_access_team_member_id_fkey"
            columns: ["team_member_id"]
            isOneToOne: false
            referencedRelation: "team_members"
            referencedColumns: ["id"]
          },
        ]
      }
      notifications: {
        Row: {
          created_at: string
          id: string
          is_read: boolean
          is_sent: boolean
          message: string | null
          notification_type: string
          recipient_id: string | null
          reference_id: string | null
          reference_type: string | null
          sent_at: string | null
          title: string
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          id?: string
          is_read?: boolean
          is_sent?: boolean
          message?: string | null
          notification_type: string
          recipient_id?: string | null
          reference_id?: string | null
          reference_type?: string | null
          sent_at?: string | null
          title: string
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          id?: string
          is_read?: boolean
          is_sent?: boolean
          message?: string | null
          notification_type?: string
          recipient_id?: string | null
          reference_id?: string | null
          reference_type?: string | null
          sent_at?: string | null
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      pay_schedules: {
        Row: {
          created_at: string
          frequency: string
          id: string
          is_default: boolean | null
          name: string
          pay_day: number | null
          second_pay_day: number | null
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          frequency?: string
          id?: string
          is_default?: boolean | null
          name: string
          pay_day?: number | null
          second_pay_day?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          frequency?: string
          id?: string
          is_default?: boolean | null
          name?: string
          pay_day?: number | null
          second_pay_day?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      payouts: {
        Row: {
          amount: number
          created_at: string
          id: string
          processed_at: string | null
          requested_at: string
          status: string
          user_id: string
        }
        Insert: {
          amount: number
          created_at?: string
          id?: string
          processed_at?: string | null
          requested_at?: string
          status?: string
          user_id: string
        }
        Update: {
          amount?: number
          created_at?: string
          id?: string
          processed_at?: string | null
          requested_at?: string
          status?: string
          user_id?: string
        }
        Relationships: []
      }
      payroll: {
        Row: {
          client_id: string
          created_at: string
          employee_name: string
          federal_tax: number
          gross_pay: number
          id: string
          medicare: number
          net_pay: number
          notes: string | null
          other_deductions: number
          pay_date: string
          pay_period_end: string
          pay_period_start: string
          social_security: number
          state_tax: number
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          client_id: string
          created_at?: string
          employee_name: string
          federal_tax?: number
          gross_pay?: number
          id?: string
          medicare?: number
          net_pay?: number
          notes?: string | null
          other_deductions?: number
          pay_date: string
          pay_period_end: string
          pay_period_start: string
          social_security?: number
          state_tax?: number
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          client_id?: string
          created_at?: string
          employee_name?: string
          federal_tax?: number
          gross_pay?: number
          id?: string
          medicare?: number
          net_pay?: number
          notes?: string | null
          other_deductions?: number
          pay_date?: string
          pay_period_end?: string
          pay_period_start?: string
          social_security?: number
          state_tax?: number
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      payroll_run_items: {
        Row: {
          benefit_deductions: number
          created_at: string
          employee_id: string
          federal_tax: number
          gross_pay: number
          hours_worked: number
          id: string
          medicare: number
          net_pay: number
          other_deductions: number
          overtime_hours: number
          payroll_run_id: string
          regular_hours: number
          social_security: number
          state_tax: number
          total_deductions: number
          updated_at: string
        }
        Insert: {
          benefit_deductions?: number
          created_at?: string
          employee_id: string
          federal_tax?: number
          gross_pay?: number
          hours_worked?: number
          id?: string
          medicare?: number
          net_pay?: number
          other_deductions?: number
          overtime_hours?: number
          payroll_run_id: string
          regular_hours?: number
          social_security?: number
          state_tax?: number
          total_deductions?: number
          updated_at?: string
        }
        Update: {
          benefit_deductions?: number
          created_at?: string
          employee_id?: string
          federal_tax?: number
          gross_pay?: number
          hours_worked?: number
          id?: string
          medicare?: number
          net_pay?: number
          other_deductions?: number
          overtime_hours?: number
          payroll_run_id?: string
          regular_hours?: number
          social_security?: number
          state_tax?: number
          total_deductions?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "payroll_run_items_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "payroll_run_items_payroll_run_id_fkey"
            columns: ["payroll_run_id"]
            isOneToOne: false
            referencedRelation: "payroll_runs"
            referencedColumns: ["id"]
          },
        ]
      }
      payroll_runs: {
        Row: {
          approved_at: string | null
          approved_by: string | null
          created_at: string
          id: string
          notes: string | null
          pay_date: string
          pay_period_end: string
          pay_period_start: string
          processed_at: string | null
          run_name: string
          status: string
          total_deductions: number
          total_gross_pay: number
          total_net_pay: number
          total_taxes: number
          updated_at: string
          user_id: string
        }
        Insert: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          id?: string
          notes?: string | null
          pay_date: string
          pay_period_end: string
          pay_period_start: string
          processed_at?: string | null
          run_name: string
          status?: string
          total_deductions?: number
          total_gross_pay?: number
          total_net_pay?: number
          total_taxes?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          id?: string
          notes?: string | null
          pay_date?: string
          pay_period_end?: string
          pay_period_start?: string
          processed_at?: string | null
          run_name?: string
          status?: string
          total_deductions?: number
          total_gross_pay?: number
          total_net_pay?: number
          total_taxes?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      product_recommendations: {
        Row: {
          category: string
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          price: number
          product_name: string
          updated_at: string
          user_id: string
        }
        Insert: {
          category?: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          price?: number
          product_name: string
          updated_at?: string
          user_id: string
        }
        Update: {
          category?: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          price?: number
          product_name?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      profiles: {
        Row: {
          avatar_url: string | null
          business_address: string | null
          business_city: string | null
          business_name: string | null
          business_phone: string | null
          business_state: string | null
          business_zip: string | null
          created_at: string | null
          ein: string | null
          email: string | null
          full_name: string | null
          id: string
          trial_ends_at: string | null
          updated_at: string | null
        }
        Insert: {
          avatar_url?: string | null
          business_address?: string | null
          business_city?: string | null
          business_name?: string | null
          business_phone?: string | null
          business_state?: string | null
          business_zip?: string | null
          created_at?: string | null
          ein?: string | null
          email?: string | null
          full_name?: string | null
          id: string
          trial_ends_at?: string | null
          updated_at?: string | null
        }
        Update: {
          avatar_url?: string | null
          business_address?: string | null
          business_city?: string | null
          business_name?: string | null
          business_phone?: string | null
          business_state?: string | null
          business_zip?: string | null
          created_at?: string | null
          ein?: string | null
          email?: string | null
          full_name?: string | null
          id?: string
          trial_ends_at?: string | null
          updated_at?: string | null
        }
        Relationships: []
      }
      project_milestones: {
        Row: {
          completed_at: string | null
          created_at: string
          description: string | null
          due_date: string | null
          id: string
          name: string
          project_id: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          completed_at?: string | null
          created_at?: string
          description?: string | null
          due_date?: string | null
          id?: string
          name: string
          project_id: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          completed_at?: string | null
          created_at?: string
          description?: string | null
          due_date?: string | null
          id?: string
          name?: string
          project_id?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "project_milestones_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      project_team_members: {
        Row: {
          assigned_at: string
          employee_id: string
          id: string
          project_id: string
          role: string | null
          user_id: string
        }
        Insert: {
          assigned_at?: string
          employee_id: string
          id?: string
          project_id: string
          role?: string | null
          user_id: string
        }
        Update: {
          assigned_at?: string
          employee_id?: string
          id?: string
          project_id?: string
          role?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "project_team_members_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "project_team_members_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      projects: {
        Row: {
          billing_rate: number | null
          budget: number
          client_name: string
          created_at: string
          description: string | null
          due_date: string | null
          id: string
          name: string
          spent: number
          start_date: string | null
          status: string
          team_size: number | null
          updated_at: string
          user_id: string
        }
        Insert: {
          billing_rate?: number | null
          budget?: number
          client_name: string
          created_at?: string
          description?: string | null
          due_date?: string | null
          id?: string
          name: string
          spent?: number
          start_date?: string | null
          status?: string
          team_size?: number | null
          updated_at?: string
          user_id: string
        }
        Update: {
          billing_rate?: number | null
          budget?: number
          client_name?: string
          created_at?: string
          description?: string | null
          due_date?: string | null
          id?: string
          name?: string
          spent?: number
          start_date?: string | null
          status?: string
          team_size?: number | null
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      pto_balances: {
        Row: {
          accrual_rate: number
          accrued_hours: number
          balance_hours: number
          created_at: string
          employee_id: string
          id: string
          max_balance: number | null
          pto_type: string
          updated_at: string
          used_hours: number
        }
        Insert: {
          accrual_rate?: number
          accrued_hours?: number
          balance_hours?: number
          created_at?: string
          employee_id: string
          id?: string
          max_balance?: number | null
          pto_type: string
          updated_at?: string
          used_hours?: number
        }
        Update: {
          accrual_rate?: number
          accrued_hours?: number
          balance_hours?: number
          created_at?: string
          employee_id?: string
          id?: string
          max_balance?: number | null
          pto_type?: string
          updated_at?: string
          used_hours?: number
        }
        Relationships: [
          {
            foreignKeyName: "pto_balances_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
        ]
      }
      pto_requests: {
        Row: {
          approved_at: string | null
          approved_by: string | null
          created_at: string
          employee_id: string
          end_date: string
          hours_requested: number
          id: string
          notes: string | null
          pto_type: string
          reason: string | null
          rejection_reason: string | null
          start_date: string
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          employee_id: string
          end_date: string
          hours_requested: number
          id?: string
          notes?: string | null
          pto_type: string
          reason?: string | null
          rejection_reason?: string | null
          start_date: string
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          employee_id?: string
          end_date?: string
          hours_requested?: number
          id?: string
          notes?: string | null
          pto_type?: string
          reason?: string | null
          rejection_reason?: string | null
          start_date?: string
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "pto_requests_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
        ]
      }
      receipts: {
        Row: {
          ai_confidence: number | null
          ai_processed_at: string | null
          amount: number | null
          category: string | null
          created_at: string
          description: string | null
          file_name: string
          file_path: string
          file_size: number | null
          file_type: string | null
          id: string
          merchant_name: string | null
          payment_method: string | null
          raw_ai_response: Json | null
          receipt_date: string | null
          status: string
          tax_amount: number | null
          transaction_id: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          ai_confidence?: number | null
          ai_processed_at?: string | null
          amount?: number | null
          category?: string | null
          created_at?: string
          description?: string | null
          file_name: string
          file_path: string
          file_size?: number | null
          file_type?: string | null
          id?: string
          merchant_name?: string | null
          payment_method?: string | null
          raw_ai_response?: Json | null
          receipt_date?: string | null
          status?: string
          tax_amount?: number | null
          transaction_id?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          ai_confidence?: number | null
          ai_processed_at?: string | null
          amount?: number | null
          category?: string | null
          created_at?: string
          description?: string | null
          file_name?: string
          file_path?: string
          file_size?: number | null
          file_type?: string | null
          id?: string
          merchant_name?: string | null
          payment_method?: string | null
          raw_ai_response?: Json | null
          receipt_date?: string | null
          status?: string
          tax_amount?: number | null
          transaction_id?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "receipts_transaction_id_fkey"
            columns: ["transaction_id"]
            isOneToOne: false
            referencedRelation: "transactions"
            referencedColumns: ["id"]
          },
        ]
      }
      reconciliation_matches: {
        Row: {
          bank_transaction_id: string | null
          created_at: string
          id: string
          ledger_transaction_id: string | null
          matched_at: string
          user_id: string
        }
        Insert: {
          bank_transaction_id?: string | null
          created_at?: string
          id?: string
          ledger_transaction_id?: string | null
          matched_at?: string
          user_id: string
        }
        Update: {
          bank_transaction_id?: string | null
          created_at?: string
          id?: string
          ledger_transaction_id?: string | null
          matched_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "reconciliation_matches_bank_transaction_id_fkey"
            columns: ["bank_transaction_id"]
            isOneToOne: false
            referencedRelation: "bank_transactions"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "reconciliation_matches_ledger_transaction_id_fkey"
            columns: ["ledger_transaction_id"]
            isOneToOne: false
            referencedRelation: "transactions"
            referencedColumns: ["id"]
          },
        ]
      }
      recurring_invoice_line_items: {
        Row: {
          income_account_id: string | null
          position: number | null
          created_at: string | null
          description: string
          id: string
          quantity: number
          rate: number
          recurring_invoice_id: string
        }
        Insert: {
          income_account_id?: string | null
          position?: number | null
          created_at?: string | null
          description: string
          id?: string
          quantity?: number
          rate?: number
          recurring_invoice_id: string
        }
        Update: {
          income_account_id?: string | null
          position?: number | null
          created_at?: string | null
          description?: string
          id?: string
          quantity?: number
          rate?: number
          recurring_invoice_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_invoice_line_items_recurring_invoice_id_fkey"
            columns: ["recurring_invoice_id"]
            isOneToOne: false
            referencedRelation: "recurring_invoices"
            referencedColumns: ["id"]
          },
        ]
      }
      recurring_invoices: {
        Row: {
          client_id: string | null
          interval_count: number
          interval_unit: string | null
          last_run_date: string | null
          due_days: number
          discount: number
          tax_rate: number
          tax_name: string | null
          service_package_id: string | null
          amount: number
          auto_send: boolean | null
          client_email: string | null
          client_name: string
          created_at: string
          end_date: string | null
          frequency: string
          id: string
          invoice_number_prefix: string
          next_run_date: string
          notes: string | null
          start_date: string
          status: string
          subtotal: number | null
          tax: number | null
          template_id: string | null
          terms: string | null
          updated_at: string
          user_id: string
        }
        Insert: {
          client_id?: string | null
          interval_count?: number
          interval_unit?: string | null
          last_run_date?: string | null
          due_days?: number
          discount?: number
          tax_rate?: number
          tax_name?: string | null
          service_package_id?: string | null
          amount: number
          auto_send?: boolean | null
          client_email?: string | null
          client_name: string
          created_at?: string
          end_date?: string | null
          frequency: string
          id?: string
          invoice_number_prefix?: string
          next_run_date: string
          notes?: string | null
          start_date?: string
          status?: string
          subtotal?: number | null
          tax?: number | null
          template_id?: string | null
          terms?: string | null
          updated_at?: string
          user_id: string
        }
        Update: {
          client_id?: string | null
          interval_count?: number
          interval_unit?: string | null
          last_run_date?: string | null
          due_days?: number
          discount?: number
          tax_rate?: number
          tax_name?: string | null
          service_package_id?: string | null
          amount?: number
          auto_send?: boolean | null
          client_email?: string | null
          client_name?: string
          created_at?: string
          end_date?: string | null
          frequency?: string
          id?: string
          invoice_number_prefix?: string
          next_run_date?: string
          notes?: string | null
          start_date?: string
          status?: string
          subtotal?: number | null
          tax?: number | null
          template_id?: string | null
          terms?: string | null
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_invoices_template_id_fkey"
            columns: ["template_id"]
            isOneToOne: false
            referencedRelation: "invoice_templates"
            referencedColumns: ["id"]
          },
        ]
      }
      recurring_transactions: {
        Row: {
          amount: number
          category_id: string | null
          created_at: string
          description: string | null
          end_date: string | null
          frequency: string
          id: string
          is_active: boolean
          name: string
          next_occurrence: string
          start_date: string
          type: string
          updated_at: string
          user_id: string
        }
        Insert: {
          amount: number
          category_id?: string | null
          created_at?: string
          description?: string | null
          end_date?: string | null
          frequency: string
          id?: string
          is_active?: boolean
          name: string
          next_occurrence: string
          start_date: string
          type: string
          updated_at?: string
          user_id: string
        }
        Update: {
          amount?: number
          category_id?: string | null
          created_at?: string
          description?: string | null
          end_date?: string | null
          frequency?: string
          id?: string
          is_active?: boolean
          name?: string
          next_occurrence?: string
          start_date?: string
          type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "recurring_transactions_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      referrals: {
        Row: {
          commission_rate: number
          created_at: string
          earnings: number
          id: string
          referred_at: string
          referred_client_name: string
          referred_email: string | null
          status: string
          subscription_value: number
          updated_at: string
          user_id: string
        }
        Insert: {
          commission_rate?: number
          created_at?: string
          earnings?: number
          id?: string
          referred_at?: string
          referred_client_name: string
          referred_email?: string | null
          status?: string
          subscription_value?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          commission_rate?: number
          created_at?: string
          earnings?: number
          id?: string
          referred_at?: string
          referred_client_name?: string
          referred_email?: string | null
          status?: string
          subscription_value?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      schedule_c_reports: {
        Row: {
          client_id: string | null
          client_name: string
          confirmed_at: string | null
          created_at: string
          flagged_items: Json
          id: string
          is_confirmed: boolean
          recurring_subscriptions: Json
          summary: Json
          tax_year: number
          transactions: Json
          updated_at: string
          user_id: string
        }
        Insert: {
          client_id?: string | null
          client_name: string
          confirmed_at?: string | null
          created_at?: string
          flagged_items?: Json
          id?: string
          is_confirmed?: boolean
          recurring_subscriptions?: Json
          summary?: Json
          tax_year?: number
          transactions?: Json
          updated_at?: string
          user_id: string
        }
        Update: {
          client_id?: string | null
          client_name?: string
          confirmed_at?: string | null
          created_at?: string
          flagged_items?: Json
          id?: string
          is_confirmed?: boolean
          recurring_subscriptions?: Json
          summary?: Json
          tax_year?: number
          transactions?: Json
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "schedule_c_reports_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      support_tickets: {
        Row: {
          assigned_to: string | null
          category: string
          created_at: string
          email: string
          id: string
          message: string
          name: string
          priority: string
          resolved_at: string | null
          status: string
          subject: string
          ticket_number: string
          updated_at: string
          user_id: string | null
        }
        Insert: {
          assigned_to?: string | null
          category: string
          created_at?: string
          email: string
          id?: string
          message: string
          name: string
          priority?: string
          resolved_at?: string | null
          status?: string
          subject: string
          ticket_number: string
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          assigned_to?: string | null
          category?: string
          created_at?: string
          email?: string
          id?: string
          message?: string
          name?: string
          priority?: string
          resolved_at?: string | null
          status?: string
          subject?: string
          ticket_number?: string
          updated_at?: string
          user_id?: string | null
        }
        Relationships: []
      }
      task_assignees: {
        Row: {
          assigned_at: string
          assigned_by: string | null
          employee_id: string | null
          id: string
          role: string | null
          task_id: string
        }
        Insert: {
          assigned_at?: string
          assigned_by?: string | null
          employee_id?: string | null
          id?: string
          role?: string | null
          task_id: string
        }
        Update: {
          assigned_at?: string
          assigned_by?: string | null
          employee_id?: string | null
          id?: string
          role?: string | null
          task_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_assignees_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "task_assignees_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      task_status_history: {
        Row: {
          changed_at: string
          id: string
          new_status: string
          notes: string | null
          old_status: string | null
          task_id: string
          user_id: string
        }
        Insert: {
          changed_at?: string
          id?: string
          new_status: string
          notes?: string | null
          old_status?: string | null
          task_id: string
          user_id: string
        }
        Update: {
          changed_at?: string
          id?: string
          new_status?: string
          notes?: string | null
          old_status?: string | null
          task_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "task_status_history_task_id_fkey"
            columns: ["task_id"]
            isOneToOne: false
            referencedRelation: "tasks"
            referencedColumns: ["id"]
          },
        ]
      }
      task_templates: {
        Row: {
          category: string
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          priority: string
          recurrence_day: number | null
          recurrence_type: string | null
          title: string
          updated_at: string
          user_id: string
        }
        Insert: {
          category: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          priority?: string
          recurrence_day?: number | null
          recurrence_type?: string | null
          title: string
          updated_at?: string
          user_id: string
        }
        Update: {
          category?: string
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          priority?: string
          recurrence_day?: number | null
          recurrence_type?: string | null
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      tasks: {
        Row: {
          assigned_to: string | null
          category: string | null
          client_id: string | null
          completed_at: string | null
          completed_by: string | null
          created_at: string
          description: string | null
          due_date: string
          id: string
          priority: string
          recurrence_type: string | null
          status: string
          template_id: string | null
          title: string
          updated_at: string
          user_id: string
        }
        Insert: {
          assigned_to?: string | null
          category?: string | null
          client_id?: string | null
          completed_at?: string | null
          completed_by?: string | null
          created_at?: string
          description?: string | null
          due_date: string
          id?: string
          priority?: string
          recurrence_type?: string | null
          status?: string
          template_id?: string | null
          title: string
          updated_at?: string
          user_id: string
        }
        Update: {
          assigned_to?: string | null
          category?: string | null
          client_id?: string | null
          completed_at?: string | null
          completed_by?: string | null
          created_at?: string
          description?: string | null
          due_date?: string
          id?: string
          priority?: string
          recurrence_type?: string | null
          status?: string
          template_id?: string | null
          title?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "tasks_assigned_to_fkey"
            columns: ["assigned_to"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "tasks_template_id_fkey"
            columns: ["template_id"]
            isOneToOne: false
            referencedRelation: "task_templates"
            referencedColumns: ["id"]
          },
        ]
      }
      tax_rates: {
        Row: {
          created_at: string
          description: string | null
          id: string
          is_active: boolean
          name: string
          rate: number
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          name: string
          rate?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          is_active?: boolean
          name?: string
          rate?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      tax_return_reviews: {
        Row: {
          action: string
          created_at: string
          id: string
          notes: string | null
          tax_return_id: string
          user_id: string
        }
        Insert: {
          action: string
          created_at?: string
          id?: string
          notes?: string | null
          tax_return_id: string
          user_id: string
        }
        Update: {
          action?: string
          created_at?: string
          id?: string
          notes?: string | null
          tax_return_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "tax_return_reviews_tax_return_id_fkey"
            columns: ["tax_return_id"]
            isOneToOne: false
            referencedRelation: "tax_returns"
            referencedColumns: ["id"]
          },
        ]
      }
      tax_returns: {
        Row: {
          adjusted_gross_income: number | null
          amount_owed: number | null
          business_income: number | null
          charitable_contributions: number | null
          child_tax_credit: number | null
          client_id: string
          client_notes: string | null
          created_at: string
          deadline: string
          education_credits: number | null
          estimated_payments: number | null
          federal_withholding: number | null
          filing_type: string
          id: string
          investment_income: number | null
          itemized_deductions: number | null
          medical_expenses: number | null
          mortgage_interest: number | null
          notes: string | null
          other_credits: number | null
          other_income: number | null
          refund_amount: number | null
          review_notes: string | null
          review_status: string | null
          reviewed_at: string | null
          sent_for_review_at: string | null
          standard_deduction: number | null
          state_local_taxes: number | null
          status: string
          tax_year: number
          taxable_income: number | null
          total_credits: number | null
          total_deductions: number | null
          total_income: number | null
          total_tax: number | null
          updated_at: string
          user_id: string
          wages: number | null
        }
        Insert: {
          adjusted_gross_income?: number | null
          amount_owed?: number | null
          business_income?: number | null
          charitable_contributions?: number | null
          child_tax_credit?: number | null
          client_id: string
          client_notes?: string | null
          created_at?: string
          deadline: string
          education_credits?: number | null
          estimated_payments?: number | null
          federal_withholding?: number | null
          filing_type: string
          id?: string
          investment_income?: number | null
          itemized_deductions?: number | null
          medical_expenses?: number | null
          mortgage_interest?: number | null
          notes?: string | null
          other_credits?: number | null
          other_income?: number | null
          refund_amount?: number | null
          review_notes?: string | null
          review_status?: string | null
          reviewed_at?: string | null
          sent_for_review_at?: string | null
          standard_deduction?: number | null
          state_local_taxes?: number | null
          status?: string
          tax_year: number
          taxable_income?: number | null
          total_credits?: number | null
          total_deductions?: number | null
          total_income?: number | null
          total_tax?: number | null
          updated_at?: string
          user_id: string
          wages?: number | null
        }
        Update: {
          adjusted_gross_income?: number | null
          amount_owed?: number | null
          business_income?: number | null
          charitable_contributions?: number | null
          child_tax_credit?: number | null
          client_id?: string
          client_notes?: string | null
          created_at?: string
          deadline?: string
          education_credits?: number | null
          estimated_payments?: number | null
          federal_withholding?: number | null
          filing_type?: string
          id?: string
          investment_income?: number | null
          itemized_deductions?: number | null
          medical_expenses?: number | null
          mortgage_interest?: number | null
          notes?: string | null
          other_credits?: number | null
          other_income?: number | null
          refund_amount?: number | null
          review_notes?: string | null
          review_status?: string | null
          reviewed_at?: string | null
          sent_for_review_at?: string | null
          standard_deduction?: number | null
          state_local_taxes?: number | null
          status?: string
          tax_year?: number
          taxable_income?: number | null
          total_credits?: number | null
          total_deductions?: number | null
          total_income?: number | null
          total_tax?: number | null
          updated_at?: string
          user_id?: string
          wages?: number | null
        }
        Relationships: [
          {
            foreignKeyName: "tax_returns_client_id_fkey"
            columns: ["client_id"]
            isOneToOne: false
            referencedRelation: "clients"
            referencedColumns: ["id"]
          },
        ]
      }
      team_members: {
        Row: {
          can_edit: boolean
          created_at: string
          email: string
          first_name: string
          id: string
          invite_accepted_at: string | null
          invite_sent_at: string | null
          invite_token: string | null
          is_active: boolean
          last_login_at: string | null
          last_name: string
          owner_id: string
          role: Database["public"]["Enums"]["permission_level"]
          updated_at: string
          user_id: string | null
        }
        Insert: {
          can_edit?: boolean
          created_at?: string
          email: string
          first_name: string
          id?: string
          invite_accepted_at?: string | null
          invite_sent_at?: string | null
          invite_token?: string | null
          is_active?: boolean
          last_login_at?: string | null
          last_name: string
          owner_id: string
          role?: Database["public"]["Enums"]["permission_level"]
          updated_at?: string
          user_id?: string | null
        }
        Update: {
          can_edit?: boolean
          created_at?: string
          email?: string
          first_name?: string
          id?: string
          invite_accepted_at?: string | null
          invite_sent_at?: string | null
          invite_token?: string | null
          is_active?: boolean
          last_login_at?: string | null
          last_name?: string
          owner_id?: string
          role?: Database["public"]["Enums"]["permission_level"]
          updated_at?: string
          user_id?: string | null
        }
        Relationships: []
      }
      time_entries: {
        Row: {
          approval_status: string
          approved_at: string | null
          approved_by: string | null
          break_minutes: number
          clock_in: string
          clock_out: string | null
          created_at: string
          employee_id: string
          entry_date: string
          id: string
          is_billable: boolean
          is_overtime: boolean
          notes: string | null
          project_id: string | null
          rejection_reason: string | null
          timesheet_id: string
          total_hours: number
          updated_at: string
        }
        Insert: {
          approval_status?: string
          approved_at?: string | null
          approved_by?: string | null
          break_minutes?: number
          clock_in: string
          clock_out?: string | null
          created_at?: string
          employee_id: string
          entry_date: string
          id?: string
          is_billable?: boolean
          is_overtime?: boolean
          notes?: string | null
          project_id?: string | null
          rejection_reason?: string | null
          timesheet_id: string
          total_hours?: number
          updated_at?: string
        }
        Update: {
          approval_status?: string
          approved_at?: string | null
          approved_by?: string | null
          break_minutes?: number
          clock_in?: string
          clock_out?: string | null
          created_at?: string
          employee_id?: string
          entry_date?: string
          id?: string
          is_billable?: boolean
          is_overtime?: boolean
          notes?: string | null
          project_id?: string | null
          rejection_reason?: string | null
          timesheet_id?: string
          total_hours?: number
          updated_at?: string
        }
        Relationships: [
          {
            foreignKeyName: "time_entries_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "time_entries_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "time_entries_timesheet_id_fkey"
            columns: ["timesheet_id"]
            isOneToOne: false
            referencedRelation: "timesheets"
            referencedColumns: ["id"]
          },
        ]
      }
      time_entry_approvals: {
        Row: {
          action: string
          approved_by: string
          created_at: string
          id: string
          notes: string | null
          time_entry_id: string
          user_id: string
        }
        Insert: {
          action: string
          approved_by: string
          created_at?: string
          id?: string
          notes?: string | null
          time_entry_id: string
          user_id: string
        }
        Update: {
          action?: string
          approved_by?: string
          created_at?: string
          id?: string
          notes?: string | null
          time_entry_id?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "time_entry_approvals_time_entry_id_fkey"
            columns: ["time_entry_id"]
            isOneToOne: false
            referencedRelation: "time_entries"
            referencedColumns: ["id"]
          },
        ]
      }
      timesheets: {
        Row: {
          approved_at: string | null
          approved_by: string | null
          created_at: string
          employee_id: string
          id: string
          notes: string | null
          overtime_hours: number
          period_end: string
          period_start: string
          project_id: string | null
          regular_hours: number
          rejection_reason: string | null
          status: string
          submitted_at: string | null
          total_hours: number
          updated_at: string
          user_id: string
        }
        Insert: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          employee_id: string
          id?: string
          notes?: string | null
          overtime_hours?: number
          period_end: string
          period_start: string
          project_id?: string | null
          regular_hours?: number
          rejection_reason?: string | null
          status?: string
          submitted_at?: string | null
          total_hours?: number
          updated_at?: string
          user_id: string
        }
        Update: {
          approved_at?: string | null
          approved_by?: string | null
          created_at?: string
          employee_id?: string
          id?: string
          notes?: string | null
          overtime_hours?: number
          period_end?: string
          period_start?: string
          project_id?: string | null
          regular_hours?: number
          rejection_reason?: string | null
          status?: string
          submitted_at?: string | null
          total_hours?: number
          updated_at?: string
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "timesheets_employee_id_fkey"
            columns: ["employee_id"]
            isOneToOne: false
            referencedRelation: "employees"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "timesheets_project_id_fkey"
            columns: ["project_id"]
            isOneToOne: false
            referencedRelation: "projects"
            referencedColumns: ["id"]
          },
        ]
      }
      transaction_rules: {
        Row: {
          applied_to: string | null
          auto_add: boolean
          conditions: Json
          created_at: string
          id: string
          priority: number
          rule_name: string
          settings: Json
          status: string
          updated_at: string
          user_id: string
        }
        Insert: {
          applied_to?: string | null
          auto_add?: boolean
          conditions?: Json
          created_at?: string
          id?: string
          priority?: number
          rule_name: string
          settings?: Json
          status?: string
          updated_at?: string
          user_id: string
        }
        Update: {
          applied_to?: string | null
          auto_add?: boolean
          conditions?: Json
          created_at?: string
          id?: string
          priority?: number
          rule_name?: string
          settings?: Json
          status?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      transactions: {
        Row: {
          account_id: string | null
          amount: number
          category_id: string | null
          created_at: string | null
          date: string
          description: string
          id: string
          is_reconciled: boolean
          reconciled_at: string | null
          type: string
          updated_at: string | null
          user_id: string
        }
        Insert: {
          account_id?: string | null
          amount: number
          category_id?: string | null
          created_at?: string | null
          date?: string
          description: string
          id?: string
          is_reconciled?: boolean
          reconciled_at?: string | null
          type: string
          updated_at?: string | null
          user_id: string
        }
        Update: {
          account_id?: string | null
          amount?: number
          category_id?: string | null
          created_at?: string | null
          date?: string
          description?: string
          id?: string
          is_reconciled?: boolean
          reconciled_at?: string | null
          type?: string
          updated_at?: string | null
          user_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "transactions_account_id_fkey"
            columns: ["account_id"]
            isOneToOne: false
            referencedRelation: "chart_of_accounts"
            referencedColumns: ["id"]
          },
          {
            foreignKeyName: "transactions_category_id_fkey"
            columns: ["category_id"]
            isOneToOne: false
            referencedRelation: "categories"
            referencedColumns: ["id"]
          },
        ]
      }
      user_roles: {
        Row: {
          created_at: string
          description: string | null
          id: string
          is_custom: boolean | null
          permissions: Json | null
          role_name: string
          role_type: Database["public"]["Enums"]["role_type"]
          updated_at: string
          user_id: string
        }
        Insert: {
          created_at?: string
          description?: string | null
          id?: string
          is_custom?: boolean | null
          permissions?: Json | null
          role_name: string
          role_type?: Database["public"]["Enums"]["role_type"]
          updated_at?: string
          user_id: string
        }
        Update: {
          created_at?: string
          description?: string | null
          id?: string
          is_custom?: boolean | null
          permissions?: Json | null
          role_name?: string
          role_type?: Database["public"]["Enums"]["role_type"]
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
      workflow_execution_history: {
        Row: {
          action_result: Json | null
          created_at: string
          error_message: string | null
          executed_at: string
          id: string
          status: string
          trigger_data: Json | null
          user_id: string
          workflow_id: string
        }
        Insert: {
          action_result?: Json | null
          created_at?: string
          error_message?: string | null
          executed_at?: string
          id?: string
          status: string
          trigger_data?: Json | null
          user_id: string
          workflow_id: string
        }
        Update: {
          action_result?: Json | null
          created_at?: string
          error_message?: string | null
          executed_at?: string
          id?: string
          status?: string
          trigger_data?: Json | null
          user_id?: string
          workflow_id?: string
        }
        Relationships: [
          {
            foreignKeyName: "workflow_execution_history_workflow_id_fkey"
            columns: ["workflow_id"]
            isOneToOne: false
            referencedRelation: "workflows"
            referencedColumns: ["id"]
          },
        ]
      }
      workflows: {
        Row: {
          action_config: Json
          action_type: string
          created_at: string
          description: string | null
          failure_count: number
          id: string
          last_run_at: string | null
          name: string
          runs_today: number
          status: string
          success_count: number
          total_runs: number
          trigger_config: Json
          trigger_type: string
          updated_at: string
          user_id: string
        }
        Insert: {
          action_config?: Json
          action_type: string
          created_at?: string
          description?: string | null
          failure_count?: number
          id?: string
          last_run_at?: string | null
          name: string
          runs_today?: number
          status?: string
          success_count?: number
          total_runs?: number
          trigger_config?: Json
          trigger_type: string
          updated_at?: string
          user_id: string
        }
        Update: {
          action_config?: Json
          action_type?: string
          created_at?: string
          description?: string | null
          failure_count?: number
          id?: string
          last_run_at?: string | null
          name?: string
          runs_today?: number
          status?: string
          success_count?: number
          total_runs?: number
          trigger_config?: Json
          trigger_type?: string
          updated_at?: string
          user_id?: string
        }
        Relationships: []
      }
    }
    Views: {
      ledger_lines: {
        Row: {
          account_id: string | null
          business_id: string | null
          credit: number | null
          debit: number | null
          description: string | null
          entry_date: string | null
          entry_id: string | null
          entry_number: string | null
          line_id: string | null
          line_no: number | null
          memo: string | null
          reference: string | null
          source_id: string | null
          source_type: string | null
          status: string | null
        }
        Relationships: []
      }
      contractors_safe: {
        Row: {
          address: string | null
          business_name: string | null
          city: string | null
          created_at: string | null
          email: string | null
          first_name: string | null
          id: string | null
          last_name: string | null
          payment_terms: string | null
          phone: string | null
          rate: number | null
          state: string | null
          status: string | null
          tax_id_masked: string | null
          updated_at: string | null
          user_id: string | null
          zip_code: string | null
        }
        Insert: {
          address?: string | null
          business_name?: string | null
          city?: string | null
          created_at?: string | null
          email?: string | null
          first_name?: string | null
          id?: string | null
          last_name?: string | null
          payment_terms?: string | null
          phone?: string | null
          rate?: number | null
          state?: string | null
          status?: string | null
          tax_id_masked?: never
          updated_at?: string | null
          user_id?: string | null
          zip_code?: string | null
        }
        Update: {
          address?: string | null
          business_name?: string | null
          city?: string | null
          created_at?: string | null
          email?: string | null
          first_name?: string | null
          id?: string | null
          last_name?: string | null
          payment_terms?: string | null
          phone?: string | null
          rate?: number | null
          state?: string | null
          status?: string | null
          tax_id_masked?: never
          updated_at?: string | null
          user_id?: string | null
          zip_code?: string | null
        }
        Relationships: []
      }
      profiles_public: {
        Row: {
          avatar_url: string | null
          business_name: string | null
          created_at: string | null
          full_name: string | null
          id: string | null
          trial_ends_at: string | null
          updated_at: string | null
        }
        Insert: {
          avatar_url?: string | null
          business_name?: string | null
          created_at?: string | null
          full_name?: string | null
          id?: string | null
          trial_ends_at?: string | null
          updated_at?: string | null
        }
        Update: {
          avatar_url?: string | null
          business_name?: string | null
          created_at?: string | null
          full_name?: string | null
          id?: string | null
          trial_ends_at?: string | null
          updated_at?: string | null
        }
        Relationships: []
      }
    }
    Functions: {
      my_bank_connections: { Args: Record<PropertyKey, never>; Returns: Json }
      bank_feed_on: { Args: Record<PropertyKey, never>; Returns: boolean }
      bank_give_consent: { Args: { p_connection_id: string; p_version: string }; Returns: undefined }
      bank_decline: { Args: { p_connection_id: string }; Returns: undefined }
      bank_request: { Args: { p_business_id: string; p_days?: number; p_message?: string }; Returns: string }
      bank_connections_list: { Args: { p_business_id: string }; Returns: Json }
      bank_match_account: { Args: { p_account_id: string; p_ledger_account_id: string | null; p_from?: string }; Returns: number }
      bank_review: { Args: { p_ids: string[]; p_action: string }; Returns: number }
      arap_list: { Args: { p_business_id: string; p_kind: string; p_closed?: boolean }; Returns: Json }
      arap_document: { Args: { p_document_id: string }; Returns: Json }
      arap_save: {
        Args: { p_business_id: string; p_kind: string; p_party: string; p_number: string; p_doc_date: string; p_due_date: string | null; p_amount: number; p_memo?: string; p_document_id?: string }
        Returns: string
      }
      arap_void: { Args: { p_document_id: string; p_reason: string }; Returns: undefined }
      arap_add_payment: { Args: { p_document_id: string; p_amount: number; p_paid_on?: string; p_kind?: string; p_bank_line_id?: string; p_note?: string }; Returns: string }
      arap_remove_payment: { Args: { p_payment_id: string }; Returns: undefined }
      arap_import: { Args: { p_business_id: string; p_kind: string; p_rows: Json; p_dry_run?: boolean }; Returns: Json }
      fi_overview: { Args: { p_business_id: string }; Returns: Json }
      fi_portfolio: {
        Args: Record<string, never>
        Returns: {
          business_id: string; client_id: string | null; name: string; kind: string; role: string; last_run_at: string | null
          run_status: string | null; completeness: Json | null; metrics: Json | null; open_count: number; worst: string | null
          critical_count: number; high_count: number; drafts: number
        }[]
      }
      fi_run_analysis: { Args: { p_business_id: string }; Returns: string }
      fi_monthly: {
        Args: { p_business_id: string; p_from: string; p_to: string }
        Returns: {
          month: string; revenue: number; expenses: number; net_profit: number; cash_in: number; cash_out: number
          operating_cash: number; investing_cash: number; financing_cash: number; cash_end: number
        }[]
      }
      fi_expenses: {
        Args: { p_business_id: string; p_from: string; p_to: string }
        Returns: { month: string; account_id: string; account_name: string; section: string; amount: number }[]
      }
      fi_payees: {
        Args: { p_business_id: string; p_from: string; p_to: string }
        Returns: { payee: string; payments: number; months: number; total: number; last_date: string }[]
      }
      fi_assignees: { Args: { p_business_id: string }; Returns: { user_id: string; name: string }[] }
      fi_set_status: { Args: { p_finding_id: string; p_status: string; p_note?: string }; Returns: undefined }
      fi_mark_reviewed: { Args: { p_finding_id: string }; Returns: undefined }
      fi_assign: { Args: { p_finding_id: string; p_user_id: string | null }; Returns: undefined }
      fi_add_note: { Args: { p_finding_id: string; p_note: string }; Returns: undefined }
      fi_decide_recommendation: { Args: { p_recommendation_id: string; p_decision: string; p_body?: string; p_reason?: string }; Returns: undefined }
      fi_ai_on: { Args: Record<string, never>; Returns: boolean }
      fi_ai_status: { Args: { p_business_id: string }; Returns: Json }
      fi_ai_save: { Args: { p_business_id: string; p_enabled: boolean; p_monthly_limit: number }; Returns: undefined }
      fi_decide_insight: { Args: { p_insight_id: string; p_decision: string; p_client_text?: string; p_reason?: string }; Returns: undefined }
      fi_get_settings: { Args: { p_business_id: string }; Returns: Json }
      fi_save_settings: { Args: { p_business_id: string; p_scope: string; p_settings: Json }; Returns: undefined }
      quickstart_progress: {
        Args: Record<string, never>
        Returns: {
          step_id: string; checked_items: string[]; video_percent: number
          completed_at: string | null; completed_via: string | null
        }[]
      }
      quickstart_check_item: { Args: { p_step_id: string; p_item_id: string; p_checked: boolean }; Returns: boolean }
      quickstart_record_video: { Args: { p_percent: number }; Returns: boolean }
      quickstart_record_report: { Args: { p_report: string; p_business_id: string }; Returns: boolean }
      quickstart_reorder: { Args: { p_kind: string; p_ids: string[] }; Returns: undefined }
      public_quickstart_preview: { Args: Record<string, never>; Returns: Json }
      quickstart_admin_stats: { Args: Record<string, never>; Returns: Json }
      save_company_profile: {
        Args: {
          p_business_name?: string | null; p_address?: string | null; p_city?: string | null; p_state?: string | null
          p_zip?: string | null; p_phone?: string | null; p_ein?: string | null; p_business_type?: string | null
          p_fiscal_year_start_month?: number | null; p_accounting_method?: string | null
        }
        Returns: undefined
      }
      save_invoice: {
        Args: { p_invoice_id: string | null; p_invoice: Json; p_lines: Json }
        Returns: string
      }
      duplicate_invoice: { Args: { p_invoice_id: string }; Returns: string }
      mark_invoice_sent: { Args: { p_invoice_id: string }; Returns: undefined }
      void_invoice: { Args: { p_invoice_id: string; p_reason: string }; Returns: undefined }
      void_invoice_payment: { Args: { p_payment_id: string; p_reason: string }; Returns: undefined }
      record_invoice_refund: {
        Args: {
          p_invoice_id: string; p_refund_date: string; p_amount: number; p_account_id?: string | null
          p_method?: string | null; p_reference?: string | null; p_notes?: string | null; p_payment_id?: string | null
        }
        Returns: string
      }
      void_invoice_refund: { Args: { p_refund_id: string; p_reason: string }; Returns: undefined }
      invoice_history: {
        Args: { p_invoice_id: string }
        Returns: { at: string; action: string; user_name: string | null; details: Json }[]
      }
      generate_due_recurring_invoices: {
        Args: { p_as_of?: string; p_recurring_id?: string | null }
        Returns: {
          recurring_invoice_id: string; period_start: string; invoice_id: string; invoice_number: string
          auto_send: boolean; client_email: string | null
        }[]
      }
      start_arrangement_billing: {
        Args: { p_subscription_id: string; p_start?: string | null; p_auto_send?: boolean }
        Returns: string
      }
      ar_aging: {
        Args: { p_as_of?: string; p_firm?: string | null }
        Returns: {
          client_id: string | null; client_name: string; invoice_id: string; invoice_number: string
          issue_date: string; due_date: string; amount: number; paid: number; balance: number
          days_past_due: number; bucket: string
        }[]
      }
      invoice_dashboard: {
        Args: { p_from?: string | null; p_to?: string | null; p_as_of?: string; p_firm?: string | null }
        Returns: {
          total_invoiced: number; invoiced_count: number; total_paid: number
          outstanding: number; outstanding_count: number; overdue: number; overdue_count: number
          draft_amount: number; draft_count: number; recurring_monthly: number; recurring_count: number
        }[]
      }
      ar_summary: {
        Args: { p_as_of?: string; p_firm?: string | null }
        Returns: { aging_total: number; ledger_ar: number; legacy_paid: number; legacy_paid_count: number; other_difference: number }[]
      }
      client_statement: {
        Args: { p_client_id: string; p_from: string; p_to: string }
        Returns: {
          line_no: number; line_date: string; kind: string; reference: string | null; description: string
          charge: number | null; credit: number | null; balance: number; invoice_id: string | null
        }[]
      }
      save_recurring_invoice: {
        Args: { p_id: string | null; p_data: Json; p_lines: Json }
        Returns: string
      }
      set_recurring_status: {
        Args: { p_id: string; p_status: string; p_skip_missed?: boolean }
        Returns: string
      }
      set_arrangement_status: {
        Args: { p_id: string; p_status: string; p_skip_missed?: boolean }
        Returns: undefined
      }
      invoice_display_status: {
        Args: { p_status: string; p_due_date: string; p_amount: number; p_amount_paid: number; p_as_of?: string }
        Returns: string
      }
      business_dashboard: {
        Args: {
          p_business_id: string
          p_from: string
          p_to: string
          p_compare_from?: string | null
          p_compare_to?: string | null
        }
        Returns: Json
      }
      my_firm: {
        Args: Record<PropertyKey, never>
        Returns: {
          firm_name: string
          firm_owner_id: string
          is_owner: boolean
          my_role: string
          owner_email: string | null
          team_member_id: string | null
        }[]
      }
      my_permissions: { Args: { p_business_id: string }; Returns: string[] }
      suggest_bank_lines: { Args: { p_business_id: string; p_line_ids?: string[] | null }; Returns: number }
      approve_bank_lines: {
        Args: { p_line_ids: string[]; p_account_id?: string | null; p_bank_account_id?: string | null }
        Returns: Json
      }
      recategorize_bank_line: {
        Args: { p_line_id: string; p_account_id: string | null; p_reason: string; p_split?: Json | null }
        Returns: string
      }
      unapprove_bank_line: { Args: { p_line_id: string; p_reason: string }; Returns: undefined }
      exclude_bank_lines: { Args: { p_line_ids: string[]; p_reason?: string | null }; Returns: number }
      include_bank_lines: { Args: { p_line_ids: string[] }; Returns: number }
      bank_line_match_candidates: {
        Args: { p_line_id: string; p_days?: number }
        Returns: {
          journal_entry_id: string; entry_number: string; entry_date: string; memo: string | null
          reference: string | null; source_type: string | null; amount: number; day_gap: number
        }[]
      }
      match_bank_line: { Args: { p_line_id: string; p_journal_entry_id: string }; Returns: undefined }
      report_context: {
        Args: { p_business_id: string }
        Returns: {
          business_id: string; books_name: string; firm_name: string; client_id: string | null; client_name: string | null
          accounting_method: string; fiscal_year_start_month: number; lock_date: string | null
        }[]
      }
      report_basis_notes: {
        Args: { p_business_id: string; p_from: string | null; p_to: string }
        Returns: { arap_entries_as_posted: number; payments_without_invoice: number }[]
      }
      report_profit_loss: {
        Args: { p_business_id: string; p_from: string[]; p_to: string[]; p_basis?: string | null }
        Returns: {
          col: number; section: string; report_group: string; group_label: string; group_sort: number
          account_id: string; account_number: string | null; account_name: string; amount: number
        }[]
      }
      report_balance_sheet: {
        Args: { p_business_id: string; p_as_of: string[]; p_basis?: string | null }
        Returns: {
          col: number; section: string; report_group: string; group_label: string; group_sort: number
          account_id: string | null; account_number: string | null; account_name: string; amount: number; kind: string
        }[]
      }
      report_cash_flow: {
        Args: { p_business_id: string; p_from: string[]; p_to: string[]; p_basis?: string | null }
        Returns: { col: number; section: string; line_key: string; line_label: string; line_sort: number; amount: number }[]
      }
      reconciliation_accounts: {
        Args: { p_business_id: string }
        Returns: {
          account_id: string; account_name: string; account_number: string | null; account_class: string; is_active: boolean
          register_balance: number; last_reconciled_date: string | null; last_statement_balance: number | null
          reconciliations: number; open_reconciliation_id: string | null; open_period_end: string | null; uncleared_count: number
        }[]
      }
      reconciliation_summary: {
        Args: { p_reconciliation_id: string }
        Returns: {
          id: string; business_id: string; account_id: string; account_name: string; account_class: string
          period_start: string | null; period_end: string; status: string
          statement_beginning_balance: number; statement_ending_balance: number
          cleared_increases: number; cleared_decreases: number; cleared_count: number; cleared_balance: number; difference: number
          uncleared_increases: number; uncleared_decreases: number; uncleared_count: number; register_balance: number
          adjustment_entry_id: string | null; adjustment_reason: string | null
          completed_at: string | null; completed_by: string | null; completed_by_name: string | null
          created_at: string; can_undo: boolean
        }[]
      }
      reconciliation_lines: {
        Args: { p_reconciliation_id: string }
        Returns: {
          line_id: string; entry_id: string; entry_number: string | null; entry_date: string; memo: string | null
          reference: string | null; description: string | null; source_type: string | null; source_id: string | null
          debit: number; credit: number; amount: number; cleared: boolean
        }[]
      }
      start_reconciliation: {
        Args: {
          p_business_id: string; p_account_id: string; p_period_end: string; p_statement_ending_balance: number
          p_period_start?: string | null
        }
        Returns: string
      }
      update_reconciliation: {
        Args: { p_reconciliation_id: string; p_period_end: string; p_statement_ending_balance: number; p_period_start?: string | null }
        Returns: string
      }
      set_reconciliation_lines: {
        Args: { p_reconciliation_id: string; p_line_ids: string[]; p_cleared: boolean }
        Returns: number
      }
      complete_reconciliation: {
        Args: { p_reconciliation_id: string; p_adjustment_reason?: string | null; p_adjustment_account_id?: string | null }
        Returns: string
      }
      undo_reconciliation: { Args: { p_reconciliation_id: string; p_reason: string }; Returns: string }
      delete_reconciliation: { Args: { p_reconciliation_id: string }; Returns: undefined }
      report_trial_balance: {
        Args: { p_business_id: string; p_as_of: string[]; p_basis?: string | null }
        Returns: {
          col: number; account_id: string | null; account_number: string | null; account_name: string
          account_class: string | null; report_group: string | null; debit: number; credit: number; kind: string
        }[]
      }
      report_general_ledger: {
        Args: {
          p_business_id: string; p_from: string; p_to: string; p_basis?: string | null
          p_account_ids?: string[] | null; p_search?: string | null
        }
        Returns: {
          account_id: string; account_number: string | null; account_name: string; account_class: string | null
          row_kind: string; entry_id: string | null; entry_number: string | null; entry_date: string; memo: string | null
          description: string | null; reference: string | null; source_type: string | null; source_id: string | null
          debit: number | null; credit: number | null; balance: number; converted: boolean
        }[]
      }
      bank_lines_summary: { Args: { p_business_id: string; p_from?: string | null; p_to?: string | null }; Returns: Json }
      bank_line_history: {
        Args: { p_line_id: string }
        Returns: { created_at: string; action: string; user_name: string; details: Json }[]
      }
      add_bank_account: {
        Args: {
          p_business_id: string; p_name: string; p_kind: string; p_institution?: string | null; p_last4?: string | null
          p_opening_balance?: number; p_opening_date?: string | null; p_client_bank_account_id?: string | null
        }
        Returns: string
      }
      add_template_accounts: { Args: { p_business_id: string }; Returns: number }
      can_access_client_books: { Args: { p_client_id: string }; Returns: boolean }
      ensure_client_books: { Args: { p_client_id: string }; Returns: string }
      list_my_books: {
        Args: Record<PropertyKey, never>
        Returns: {
          accounting_method: string | null; business_id: string | null; client_id: string | null; client_number: string | null
          client_status: string | null; kind: string; lock_date: string | null; name: string; role: string
        }[]
      }
      account_balances: {
        Args: { p_business_id: string; p_to: string; p_from?: string }
        Returns: {
          account_class: string
          account_id: string
          account_number: string
          balance: number
          name: string
          normal_balance: string
          total_credit: number
          total_debit: number
        }[]
      }
      account_register: {
        Args: { p_account_id: string; p_from: string; p_to: string }
        Returns: {
          balance: number
          credit: number | null
          debit: number | null
          entry_date: string
          entry_id: string | null
          entry_number: string | null
          is_opening: boolean
          line_description: string | null
          memo: string | null
          source_type: string | null
          status: string | null
        }[]
      }
      claim_team_membership: { Args: Record<PropertyKey, never>; Returns: number }
      current_business: {
        Args: Record<PropertyKey, never>
        Returns: {
          accounting_method: string
          business_id: string
          lock_date: string | null
          name: string
          role: string
        }[]
      }
      delete_draft_entry: { Args: { p_entry_id: string }; Returns: undefined }
      firm_dashboard: {
        Args: { p_tax_year?: number | null; p_only_mine?: boolean }
        Returns: Json
      }
      firm_staff: {
        Args: Record<PropertyKey, never>
        Returns: { email: string; name: string; role: string; user_id: string }[]
      }
      ledger_integrity: {
        Args: { p_business_id: string }
        Returns: { check_name: string; detail: string; ok: boolean }[]
      }
      post_draft_entry: { Args: { p_entry_id: string }; Returns: string }
      post_journal_entry: {
        Args: {
          p_business_id: string
          p_entry_date: string
          p_memo: string
          p_reference: string
          p_lines: Json
          p_idempotency_key?: string
          p_as_draft?: boolean
        }
        Returns: string
      }
      reverse_journal_entry: {
        Args: { p_entry_id: string; p_reversal_date: string; p_memo?: string }
        Returns: string
      }
      set_lock_date: {
        Args: { p_business_id: string; p_lock_date: string | null; p_reason?: string | null }
        Returns: string
      }
      void_journal_entry: { Args: { p_entry_id: string; p_reason: string }; Returns: string }
      accrue_pto_for_payroll: {
        Args: { p_employee_id: string; p_user_id: string }
        Returns: undefined
      }
      can_view_profile: { Args: { _profile_id: string }; Returns: boolean }
      create_support_ticket: {
        Args: {
          p_name: string
          p_email: string
          p_category: string
          p_priority: string
          p_subject: string
          p_message: string
        }
        Returns: string
      }
      start_free_trial: { Args: Record<PropertyKey, never>; Returns: string }
      get_safe_profile: {
        Args: { _user_id: string }
        Returns: {
          avatar_url: string
          business_name: string
          created_at: string
          email: string
          full_name: string
          id: string
        }[]
      }
      get_team_member_permissions: {
        Args: { _user_id: string }
        Returns: {
          can_edit: boolean
          modules: Json
          role: Database["public"]["Enums"]["permission_level"]
        }[]
      }
      has_app_role: {
        Args: {
          _role: Database["public"]["Enums"]["app_role"]
          _user_id: string
        }
        Returns: boolean
      }
      mark_invitation_used: {
        Args: { p_client_user_id: string; p_token: string }
        Returns: boolean
      }
      validate_client_invitation: {
        Args: { p_token: string }
        Returns: {
          client_email: string
          client_name: string
          error_message: string
          firm_id: string
          invitation_id: string
          inviter_business_name: string
          is_valid: boolean
        }[]
      }
      accept_team_invite: {
        Args: { p_token: string; p_user_id: string }
        Returns: boolean
      }
      validate_team_invite: {
        Args: { p_token: string }
        Returns: {
          email: string
          error_message: string
          first_name: string
          inviter_business_name: string
          is_valid: boolean
          last_name: string
          owner_id: string
          role: Database["public"]["Enums"]["permission_level"]
          team_member_id: string
        }[]
      }
    }
    Enums: {
      app_role: "admin" | "user" | "client"
      permission_level: "admin" | "accountant" | "employee"
      role_type: "client" | "firm"
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {
      app_role: ["admin", "user", "client"],
      permission_level: ["admin", "accountant", "employee"],
      role_type: ["client", "firm"],
    },
  },
} as const
