"use server";
// Owner only (midtrans.edit: gateway secrets, AC-A1).
import type { SaveState } from "../../../../lib/form-state.ts";
import { adminAction } from "../../../../lib/next/actions.ts";
import { saveResult } from "../../../../lib/next/settings-result.ts";
import { clearDuitkuCredentials, setDuitkuCredentials } from "../../../../lib/settings/duitku.ts";
import { formValue } from "../../../../lib/settings/fields.ts";
import { parseEnvironment } from "../../../../lib/settings/midtrans.ts";

const PATH = "/settings/duitku";

export const setDuitkuCredentialsAction = adminAction({ permission: "midtrans.edit" }, async ({ rt }, _previous: SaveState, form: FormData): Promise<SaveState> =>
  saveResult(PATH, async () => {
    await setDuitkuCredentials(rt.sql, rt.settings, parseEnvironment(formValue(form, "environment")), { merchantCode: formValue(form, "merchantCode"), apiKey: formValue(form, "apiKey") });
    return "Merchant code and API key saved.";
  }),
);

export const clearDuitkuCredentialsAction = adminAction({ permission: "midtrans.edit" }, async ({ rt }, _previous: SaveState, form: FormData): Promise<SaveState> =>
  saveResult(PATH, async () => {
    await clearDuitkuCredentials(rt.sql, rt.settings, parseEnvironment(formValue(form, "environment")));
    return "Merchant code and API key removed.";
  }),
);
