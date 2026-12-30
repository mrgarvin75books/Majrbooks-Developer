export const SUBSCRIPTION_TIERS = {
  trial: {
    name: "Free Trial",
    price: 0,
    yearly_price: 0,
    features: [
      "Full access for 14 days",
      "All Pro features included",
      "No credit card required",
      "Explore all tools",
    ],
    modules: [
      "dashboard",
      "invoices",
      "expenses",
      "transactions",
      "reports",
      "resources",
      "payroll",
      "tax-returns",
      "tasks",
      "team",
      "accounting",
      "financial-intelligence",
      "workflow-automation",
      "tax-ai",
      "settings",
    ],
  },
  starter: {
    name: "Starter",
    price: 29,
    yearly_price: 290, // Save 2 months
    features: [
      "Basic bookkeeping",
      "Invoice creation",
      "Expense tracking",
      "Basic reports",
    ],
    modules: [
      "dashboard",
      "invoices",
      "expenses",
      "transactions",
      "reports",
      "resources",
      "settings",
    ],
  },
  pro: {
    name: "Professional",
    price: 37,
    yearly_price: 370, // Save 2 months
    features: [
      "Everything in Starter",
      "Advanced tax planning",
      "Payroll management",
      "Unlimited clients",
    ],
    modules: [
      "dashboard",
      "invoices",
      "expenses",
      "transactions",
      "reports",
      "resources",
      "payroll",
      "tax-returns",
      "tasks",
      "team",
      "accounting",
      "financial-intelligence",
      "workflow-automation",
      "settings",
    ],
  },
  enterprise: {
    name: "Enterprise",
    price: 97,
    yearly_price: 970, // Save 2 months
    features: [
      "Everything in Professional",
      "Tax AI assistant",
      "Priority support",
      "Custom integrations",
    ],
    modules: [
      "dashboard",
      "invoices",
      "expenses",
      "transactions",
      "reports",
      "resources",
      "payroll",
      "tax-returns",
      "tasks",
      "team",
      "accounting",
      "financial-intelligence",
      "workflow-automation",
      "tax-ai",
      "settings",
    ],
  },
} as const;

export const TRIAL_DURATION_DAYS = 14;

export type SubscriptionTier = keyof typeof SUBSCRIPTION_TIERS;

export type PaidTier = Exclude<SubscriptionTier, "trial">;
export type BillingCycle = "monthly" | "yearly";

export const PAID_TIERS: PaidTier[] = ["starter", "pro", "enterprise"];

export const isPaidTier = (value: unknown): value is PaidTier =>
  typeof value === "string" && (PAID_TIERS as string[]).includes(value);

/** Price in dollars for one billing period of a plan. */
export const getPlanPrice = (tier: PaidTier, cycle: BillingCycle): number =>
  cycle === "yearly" ? SUBSCRIPTION_TIERS[tier].yearly_price : SUBSCRIPTION_TIERS[tier].price;

export const hasAccessToModule = (tier: SubscriptionTier | null, module: string): boolean => {
  if (!tier) return false;
  const tierConfig = SUBSCRIPTION_TIERS[tier];
  return (tierConfig.modules as readonly string[]).includes(module);
};
