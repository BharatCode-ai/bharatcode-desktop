import path from "node:path"
import { copyFile } from "node:fs/promises"

// All edits are in the throwaway tree produced from the pinned Git archive.
// Refuse a new layout rather than publishing a half-applied desktop overlay.
export async function nativeOverlay(cwd: string) {
  const client = "apps/desktop/src/"
  const settings = "features/settings/src/"
  const replace = async (file: string, before: string, after: string) => {
    const target = path.join(cwd, file)
    const original = (await Bun.file(target).text()).replaceAll("\r\n", "\n")
    if (original.split(before).length !== 2) throw new Error("Unexpected upstream layout: " + file)
    await Bun.write(
      target,
      original.replace(before, () => after),
    )
  }
  await replace(
    settings + "shell.rs",
    'region_with("settings-content-body", inputs, ||',
    'region_with("settings-content-body", (inputs, pages::bharatcode::revision()), ||',
  )
  await replace(
    client + "shell/view/regions.rs",
    'region_with("settings-page", inputs, ||',
    'region_with("settings-page", (inputs, opencode_feature_settings::pages::bharatcode::revision()), ||',
  )
  await replace(
    client + "lib.rs",
    "if stories::playground_enabled() {",
    'if std::env::var_os("BC_PREFERENCES_PORT").is_none() && stories::playground_enabled() {',
  )
  await replace(
    client + "shell/view/draft.rs",
    "crate::egg::view::wordmark(s, p, width, above_h.map(|a| 48.0 + a), p.dark)",
    "opencode_feature_settings::pages::bharatcode::mark(p,width)",
  )
  await copyFile(path.join(import.meta.dir, "src/bharatcode.rs"), path.join(cwd, settings, "pages/bharatcode.rs"))
  const voice = "features/dictation/src/"
  for (const dir of [settings + "pages", voice])
    await copyFile(path.join(import.meta.dir, "src/bc_control.rs"), path.join(cwd, dir, "bc_control.rs"))
  await copyFile(path.join(import.meta.dir, "src/dictation.rs"), path.join(cwd, voice, "bharatcode.rs"))
  await replace(
    voice + "watch.rs",
    "        match self {\n            Backend::Fake",
    '        if std::env::var_os("BC_PREFERENCES_PORT").is_some() { return Some(Presence::Running); }\n        match self {\n            Backend::Fake',
  )
  await replace(voice + "lib.rs", "mod watch;", "mod watch;\nmod bharatcode;")
  await replace(
    voice + "lib.rs",
    "hex_client::dictate(&file, &support, SOURCE, &rx, &mut |h| {",
    "let _ = (file, support, SOURCE);\n                    bharatcode::dictate(&rx, &mut |h| {",
  )
  await replace(
    voice + "view.rs",
    '.help(opencode_i18n::t!("rune.command.prompt.dictate"))',
    '.help("Dictate · Finish to transcribe with BharatCode, Esc to discard")',
  )
  await replace(settings + "pages/mod.rs", "pub mod general;", "pub mod general;\npub mod bharatcode;")
  await replace(
    settings + "pages/general.rs",
    "    general_page_frame(p, general, timeline,",
    "    let general = col().w_full().gap(24.0).child(super::bharatcode::card::<H>(s, p)).child(general);\n    general_page_frame(p, general, timeline,",
  )
  await replace(settings + "pages/mod.rs", "    pub page: Page,", "    pub page: Page,\n    pub bc_revision:u64,")
  await replace(
    client + "dialogs/settings/split.rs",
    "poll_search_and_models: |s, tx| search::poll(s, tx) | pages::models::poll(s, tx),",
    "poll_search_and_models: |s, tx| pages::bharatcode::poll(s, tx) | search::poll(s, tx) | pages::models::poll(s, tx),",
  )
  await replace(
    client + "shell/menus/menubar.rs",
    'act_item(None, "App/InstallCli", t!("desktop.menu.installCli"), Act::InstallCli)',
    'act_item(None, "App/BharatCode", "BharatCode Account…", Act::Settings)',
  )
  await replace(
    client + "shell/menus/app_menu.rs",
    "Act::InstallCli => s.install_cli(),",
    "Act::InstallCli => s.open_settings(),",
  )
  await replace(
    client + "shell/commands/mod.rs",
    "    // Desktop's `logs.export` (`shell/commands/desktop.tsx`), beside the app menu's Export Logs….",
    '    b.add_command(CommandEntry::<App>::new("bharatcode.account", "BharatCode: Account, Browse and Marketplace", order::LOGS_EXPORT, |s, _| s.open_settings()).section("general").slash("bharatcode"));',
  )
  await replace(
    client + "workspace/system/export_logs/archive.rs",
    "    // Bundle allowlisted updater logs right after structured JSONs so tight caps preserve them.",
    '    let bc = "bharatcode-backend.json";\n    zip.add(bc, &opencode_feature_settings::pages::bharatcode::diagnostics())?;\n    included.push(bc.to_owned());\n    used_names.insert(bc.to_owned());',
  )
  for (const file of [settings + "pages/general.rs", client + "shell/commands/mod.rs"])
    await replace(file, "https://opencode.ai/desktop-feedback", "https://bharatcode.ai/account")
}
