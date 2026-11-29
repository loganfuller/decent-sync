import { Badge } from "@/components/ui/badge";
import { endingLabel } from "@/lib/questions";

/** How a Question ended, as a badge: Running while it is still being answered. */
export function QuestionEnded({ question }: { question: { ended: string | null } }) {
  const { ended } = question;
  return <Badge variant={ended === "failed" ? "destructive" : ended === "finished" ? "secondary" : "outline"}>{endingLabel(ended)}</Badge>;
}
