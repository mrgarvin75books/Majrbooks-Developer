import { Link } from "react-router-dom";
import { ArrowRight, GraduationCap, HelpCircle, Mail, Wrench } from "lucide-react";
import { QuickstartShell } from "@/components/quickstart/QuickstartShell";

const SUPPORT = [
  { to: "/resources/contact-support", icon: Mail, title: "Contact support", detail: "Send a question to the support team and get a ticket number." },
  { to: "/resources/faqs", icon: HelpCircle, title: "FAQs", detail: "Quick answers about features, billing and accounts." },
  { to: "/resources/troubleshooting", icon: Wrench, title: "Troubleshooting", detail: "What to try when something isn't working." },
  { to: "/training", icon: GraduationCap, title: "Training guide", detail: "A walkthrough of each part of the app." },
];

const GUIDES = [
  { to: "/resources/dashboard-tour", title: "Dashboard tour" },
  { to: "/resources/invoices-guide", title: "Creating and sending invoices" },
  { to: "/resources/recurring-invoices", title: "Recurring invoices" },
  { to: "/resources/expense-tracking", title: "Tracking expenses" },
  { to: "/resources/reconcile-accounts", title: "Reconciling accounts" },
  { to: "/resources/generating-reports", title: "Generating reports" },
  { to: "/resources/end-of-month-close", title: "Closing the month" },
  { to: "/resources", title: "All resources and templates" },
];

/** Help Center: the existing support and guide pages in one place. */
const QuickstartHelp = () => (
  <QuickstartShell>
    <header className="max-w-2xl">
      <h1 className="text-3xl font-bold tracking-tight">Help Center</h1>
      <p className="mt-2 text-lg text-muted-foreground">Find an answer, read a guide or ask a person.</p>
    </header>

    <ul className="mt-8 grid gap-4 sm:grid-cols-2">
      {SUPPORT.map((s) => (
        <li key={s.to}>
          <Link to={s.to} className="flex h-full items-start gap-4 rounded-xl border bg-card p-5 transition-colors hover:border-primary/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <s.icon className="mt-0.5 h-5 w-5 shrink-0 text-primary" />
            <span><span className="block font-semibold">{s.title}</span><span className="mt-1 block text-sm text-muted-foreground">{s.detail}</span></span>
          </Link>
        </li>
      ))}
    </ul>

    <section aria-labelledby="guides-heading" className="mt-10">
      <h2 id="guides-heading" className="text-xl font-semibold">Written guides</h2>
      <ul className="mt-4 grid gap-x-8 sm:grid-cols-2">
        {GUIDES.map((g) => (
          <li key={g.to} className="border-b">
            <Link to={g.to} className="group flex items-center justify-between gap-4 py-3 text-sm font-medium transition-colors hover:text-primary">
              {g.title}<ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none" />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  </QuickstartShell>
);

export default QuickstartHelp;
