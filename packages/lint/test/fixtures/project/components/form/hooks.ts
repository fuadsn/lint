import { createFormHook } from "@tanstack/react-form"

import { SubmitButton } from "./submit-button"
import { TextField } from "./text-field"

export const { useAppForm } = createFormHook({
  fieldContext: null,
  formContext: null,
  fieldComponents: { TextField },
  formComponents: { SubmitButton },
})
