// TanStack Form registers components on the useAppForm() result and on
// the AppField render argument. Those tags are member expressions, so
// they used to miss the wrapper follow that a direct import gets (#184).

import * as fs from "node:fs"
import * as path from "node:path"
import { describe, test } from "vitest"

import { noRestyle } from "../src/rules/no-restyle"
import { createTester, PAGE } from "./helpers"

const tester = createTester()
const rule = noRestyle as any
const FORM_PAGE = path.join(path.dirname(PAGE), "form-hook.tsx")

const sameFile = `
import { createFormHook } from "@tanstack/react-form"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"

function SubmitButton(props) { return <Button {...props} /> }
function TextField(props) { return <Card {...props} /> }
function OtherButton(props) { return <Card {...props} /> }
`

describe("no-restyle through createFormHook members", () => {
  test("reports the issue fixture: direct tags and form members", () => {
    tester.run("no-restyle", rule, {
      valid: [],
      invalid: [
        {
          filename: FORM_PAGE,
          code: fs.readFileSync(FORM_PAGE, "utf8"),
          errors: [
            { message: /"text-red-600" is not allowed on <Button>/ },
            {
              message:
                /"text-red-600" is not allowed on <SubmitButton>: <SubmitButton> forwards className to <Button>/,
            },
            {
              message:
                /"text-red-600" is not allowed on <form\.SubmitButton>: <form\.SubmitButton> forwards className to <Button>/,
            },
            {
              message:
                /"bg-gray-50" is not allowed on <field\.TextField>: <field\.TextField> forwards className to <Card>/,
            },
            {
              message:
                /"shadow-none" is not allowed on <field\.TextField>: <field\.TextField> forwards className to <Card>/,
            },
          ],
        },
      ],
    })
  })

  test("follows an alias, a renamed hook, and a children prop", () => {
    tester.run("no-restyle", rule, {
      valid: [
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: { TextField },
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useAppForm({})
              const icons = { Check: SubmitButton }
              return (
                <>
                  <form.NotRegistered className="text-red-600" />
                  <icons.Check className="text-red-600" />
                  <form.AppField name="title">
                    {(field) => <field.Missing className="bg-red-500" />}
                  </form.AppField>
                </>
              )
            }`,
        },
      ],
      invalid: [
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm: useForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: { TextField },
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useForm({})
              const editor = form
              return (
                <editor.AppField name="title">
                  {(field) => {
                    const control = field
                    return (
                      <>
                        <editor.SubmitButton {...{ className: "text-red-600" }} />
                        <control.TextField className="bg-red-500" />
                      </>
                    )
                  }}
                </editor.AppField>
              )
            }`,
          errors: [
            {
              message: /<editor\.SubmitButton> forwards className to <Button>/,
            },
            {
              message: /<control\.TextField> forwards className to <Card>/,
            },
          ],
        },
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: { TextField },
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useAppForm({})
              form.state.value = ""
              return (
                <form.AppField name="title" children={(field) => (
                  <field.TextField className="bg-red-500" />
                )} />
              )
            }`,
          errors: [
            { message: /<field\.TextField> forwards className to <Card>/ },
          ],
        },
      ],
    })
  })

  test("keeps each createFormHook's own components", () => {
    tester.run("no-restyle", rule, {
      valid: [],
      invalid: [
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm: useA } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton },
            })
            const { useAppForm: useB } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton: OtherButton },
            })
            export function Page() {
              const a = useA({})
              const b = useB({})
              return (
                <>
                  <a.SubmitButton className="text-red-600" />
                  <b.SubmitButton className="text-red-600" />
                </>
              )
            }`,
          errors: [
            { message: /<a\.SubmitButton> forwards className to <Button>/ },
            { message: /<b\.SubmitButton> forwards className to <Card>/ },
          ],
        },
      ],
    })
  })

  test("skips a reassigned binding, a shadow, and an unreadable spread", () => {
    tester.run("no-restyle", rule, {
      valid: [
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton },
            })
            export function Page() {
              let form = useAppForm({})
              form = null
              return <form.SubmitButton className="text-red-600" />
            }`,
        },
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useAppForm({})
              return (() => {
                const form = { SubmitButton }
                return <form.SubmitButton className="text-red-600" />
              })()
            }`,
        },
        {
          filename: PAGE,
          code: `${sameFile}
            declare const extra: { SubmitButton: typeof OtherButton }
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton, ...extra },
            })
            export function Page() {
              const form = useAppForm({})
              return <form.SubmitButton className="text-red-600" />
            }`,
        },
        {
          filename: PAGE,
          code: `
            import { Button } from "@/components/ui/button"
            function SubmitButton(props) { return <Button {...props} /> }
            function createFormHook(options) {
              return { useAppForm: () => ({ SubmitButton: options.formComponents.SubmitButton }) }
            }
            const { useAppForm } = createFormHook({
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useAppForm()
              return <form.SubmitButton className="text-red-600" />
            }`,
        },
        {
          filename: PAGE,
          code: `${sameFile}
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: {},
              formComponents: { SubmitButton },
            })
            export function Page() {
              const form = useAppForm({})
              form.SubmitButton = OtherButton
              return <form.SubmitButton className="text-red-600" />
            }`,
        },
      ],
      invalid: [
        {
          filename: PAGE,
          // An explicit key after the spread is that component. The spread
          // may still contain AppField, so the render prop is not a field.
          code: `${sameFile}
            declare const extra: object
            const { useAppForm } = createFormHook({
              fieldContext: null,
              formContext: null,
              fieldComponents: { TextField },
              formComponents: { ...extra, SubmitButton },
            })
            export function Page() {
              const form = useAppForm({})
              return (
                <form.AppField name="title">
                  {(field) => (
                    <>
                      <form.SubmitButton className="text-red-600" />
                      <field.TextField className="bg-red-500" />
                    </>
                  )}
                </form.AppField>
              )
            }`,
          errors: [
            {
              message: /<form\.SubmitButton> forwards className to <Button>/,
            },
          ],
        },
      ],
    })
  })
})
