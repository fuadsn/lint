// Issue #184. A and B are imports. C and D are createFormHook members.
import { SubmitButton } from "@/components/form/submit-button"
import { useAppForm } from "@/components/form/hooks"
import { Button } from "@/components/ui/button"

export function Page() {
  const form = useAppForm({ defaultValues: { title: "" } })
  return (
    <form.AppForm>
      <Button className="text-red-600">a</Button>
      <SubmitButton className="text-red-600">b</SubmitButton>
      <form.SubmitButton className="text-red-600">c</form.SubmitButton>
      <form.AppField name="title">
        {(field) => <field.TextField className="bg-gray-50 shadow-none" />}
      </form.AppField>
    </form.AppForm>
  )
}
