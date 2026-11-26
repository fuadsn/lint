// The fixture project has no Input. Card is the design-system component
// this wrapper forwards to, so a class on field.TextField is Card's.
import { Card } from "@/components/ui/card"

export function TextField(props: React.ComponentProps<typeof Card>) {
  return <Card {...props} />
}
