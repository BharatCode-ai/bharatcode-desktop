import { BharatCodeAccount } from "../opencode/src/bharatcode/account"
import { BharatCodeLoopback } from "../opencode/src/bharatcode/loopback"
import { accountRuntime } from "./account-runtime"

function browser(url: string) {
  if (!process.send) throw new Error("BharatCode sign-in requires the preview launcher.")
  process.send({ authorize: url })
}

export async function signIn(open: (url: string) => void = browser, switchAccount = false) {
  if (!switchAccount) {
    const status = await accountRuntime.runPromise((account) => account.status())
    if (status.state === "signed-in") return
    if (status.state === "connection-problem") throw new Error("Account check unavailable; saved login retained.")
  }
  // Do not log out first. completeAuthorization swaps the saved credential
  // only after the callback, token exchange and identity check all succeed.
  const auth = await accountRuntime.runPromise((account) =>
    account.beginAuthorization({ redirectUri: BharatCodeAccount.CLI_REDIRECT_URI, selectAccount: switchAccount }),
  )
  try {
    const session = await BharatCodeLoopback.start({ expectedState: auth.state })
    try {
      console.log("Complete BharatCode sign-in in your browser. This login is for the preview only.")
      open(auth.url)
      const callback = await session.callback
      console.log("BharatCode callback received. Verifying and saving preview sign-in…")
      const identity = await accountRuntime.runPromise((account) => account.completeAuthorization(callback))
      if ((await accountRuntime.runPromise((account) => account.accountID())) !== identity.sub)
        throw new Error("BharatCode sign-in could not be verified in the preview credential store.")
      console.log("BharatCode sign-in saved. Loading the preview…")
    } finally {
      session.close()
    }
  } finally {
    await accountRuntime.runPromise((account) => account.cancelAuthorization(auth.state))
  }
}
