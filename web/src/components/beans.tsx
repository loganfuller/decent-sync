import { Badge } from "@/components/ui/badge";
import type { BeanSummary } from "@/lib/api";

/** A Bean's name as lists show it. */
export function beanName(bean: Pick<BeanSummary, "name">): string {
  return bean.name ?? "Unnamed Bean";
}

/** Where a Bean is offered, by Location name. */
export function offeredAtText(bean: BeanSummary): string {
  // An Archived Bean is offered nowhere, which its page's banner says why.
  if (bean.archived) return "Nowhere";
  return bean.offeredAt.length === 0 ? "Nowhere" : bean.offeredAt.map((location) => location.name).join(", ");
}

/** What may need someone's attention about a Bean. That it is Archived is said by its page's banner, and by the view that lists it (#740). */
export function BeanBadges({ bean }: { bean: BeanSummary }) {
  return (
    <div className="flex flex-wrap gap-1">
      {bean.likelyDuplicates.length > 0 && <Badge variant="outline">Likely duplicate</Badge>}
    </div>
  );
}
