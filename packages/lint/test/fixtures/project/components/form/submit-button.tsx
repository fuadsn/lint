// Forwards className to Button, the same wrapper no-restyle already
// follows when SubmitButton is imported directly (#102, #184).
import { Button } from "@/components/ui/button"

export function SubmitButton(props: React.ComponentProps<typeof Button>) {
  return <Button {...props} type="submit" />
}
