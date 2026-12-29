import { useSearchParams } from "react-router-dom";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { QuickstartStats } from "./quickstart/QuickstartStats";
import { StepsManager } from "./quickstart/StepsManager";
import { TutorialsManager } from "./quickstart/TutorialsManager";
import { WelcomeSettings } from "./quickstart/WelcomeSettings";

const SECTIONS = [
  { id: "welcome", label: "Welcome video", Content: WelcomeSettings },
  { id: "steps", label: "Steps", Content: StepsManager },
  { id: "tutorials", label: "Tutorials", Content: TutorialsManager },
  { id: "progress", label: "Progress", Content: QuickstartStats },
];

/** Quickstart content for every firm. The database allows only admins to change it. */
const AdminQuickstart = () => {
  const [params, setParams] = useSearchParams();
  const section = SECTIONS.find((s) => s.id === params.get("section"))?.id ?? "welcome";
  return (
    <Card>
      <CardHeader>
        <CardTitle>Quickstart Center</CardTitle>
        <CardDescription>What every firm sees in the Quickstart. The welcome text, video and step summaries are also public, for visitors who have not signed up. Changes appear as soon as they are saved.</CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs value={section} onValueChange={(v) => setParams({ tab: "quickstart", section: v }, { replace: true })}>
          <TabsList className="h-auto flex-wrap justify-start">
            {SECTIONS.map((s) => <TabsTrigger key={s.id} value={s.id}>{s.label}</TabsTrigger>)}
          </TabsList>
          {SECTIONS.map(({ id, Content }) => <TabsContent key={id} value={id} className="mt-6"><Content /></TabsContent>)}
        </Tabs>
      </CardContent>
    </Card>
  );
};

export default AdminQuickstart;
