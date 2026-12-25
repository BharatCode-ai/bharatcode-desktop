import { BharatCodeAccount } from "../opencode/src/bharatcode/account"
import { BharatCodeLoopback } from "../opencode/src/bharatcode/loopback"
import { AppRuntime } from "../opencode/src/effect/app-runtime"

function browser(url: string) {
  const target = new URL(url)
  if (target.origin !== "https://auth.bharatcode.ai" || target.pathname !== "/auth/v1/oauth/authorize")
    throw new Error("Unexpected sign-in destination")
  const cmd =
    process.platform === "win32"
      ? ["rundll32.exe", "url.dll,FileProtocolHandler", url]
      : [process.platform === "darwin" ? "/usr/bin/open" : "xdg-open", url]
  Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" }).unref()
}

export async function signIn(open: (url: string) => void = browser) {
  const account = BharatCodeAccount.use
  const status = await AppRuntime.runPromise(account.status())
  if (status.state === "signed-in") return
  if (status.state === "connection-problem") throw new Error("Account check unavailable; saved login retained.")
  const auth = await AppRuntime.runPromise(
    account.beginAuthorization({ redirectUri: BharatCodeAccount.CLI_REDIRECT_URI }),
  )
  try {
    const session = await BharatCodeLoopback.start({ expectedState: auth.state })
    try {
      console.log("Complete BharatCode sign-in in your browser. This login is for the preview only.")
      open(auth.url)
      await AppRuntime.runPromise(account.completeAuthorization(await session.callback))
    } finally {
      session.close()
    }
  } finally {
    await AppRuntime.runPromise(account.cancelAuthorization(auth.state))
  }
}
