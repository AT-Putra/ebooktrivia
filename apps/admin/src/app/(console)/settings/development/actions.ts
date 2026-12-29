"use server";
// Owner only (app_settings.edit), development mode only: the shared password and the reset of a tester.
import type { SaveState } from "../../../../lib/form-state.ts";
import { adminAction } from "../../../../lib/next/actions.ts";
import { saveResult } from "../../../../lib/next/settings-result.ts";
import { requestTesterReset, saveDevPassword } from "../../../../lib/settings/development.ts";
import { onlyFields } from "../../../../lib/settings/fields.ts";

const PATH = "/settings/development";

export const saveDevPasswordAction = adminAction({ permission: "app_settings.edit" }, async ({ rt, admin }, _previous: SaveState, form: FormData): Promise<SaveState> =>
  saveResult(PATH, async () => {
    onlyFields(form, ["password"]);
    await saveDevPassword(rt.sql, rt.settings.mode, admin.userId, form);
    return "Password saved. Everyone has to enter the new one; the landing page follows within a minute.";
  }),
);

export const resetTesterAction = adminAction({ permission: "app_settings.edit" }, async ({ rt, admin }, _previous: SaveState, form: FormData): Promise<SaveState> =>
  saveResult(PATH, async () => {
    onlyFields(form, ["phone"]);
    await requestTesterReset(rt.sql, rt.settings.mode, admin.userId, form);
    return "Reset started. It is done in a few seconds.";
  }),
);
