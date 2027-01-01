import { spawn } from "node:child_process"

export type CommandResult = {
  exitCode: number
  stdout: string
  stderr: string
}

export type Shell = {
  (strings: TemplateStringsArray, ...values: unknown[]): ShellCommand
  escape(value: string): string
  nothrow(): Shell
}

type ShellCommand = Promise<CommandResult> & {
  quiet(): ShellCommand
  nothrow(): ShellCommand
}

export function createShell(cwd: string): Shell {
  const run = (strings: TemplateStringsArray, values: unknown[], throwOnError: boolean): ShellCommand => {
    const command = strings.reduce((result, string, index) => {
      if (index >= values.length) return result + string
      const value = values[index]
      if (value && typeof value === "object" && "raw" in value) {
        return result + string + String((value as { raw: unknown }).raw)
      }
      return result + string + quote(String(value))
    }, "")

    let throwOnFailure = throwOnError
    const promise = Promise.resolve()
      .then(() => execute(command, cwd, throwOnFailure))
      .catch((error) => {
        if (!throwOnFailure && error instanceof Error) {
          return { exitCode: 1, stdout: "", stderr: error.message }
        }
        throw error
      }) as ShellCommand
    promise.quiet = () => promise
    promise.nothrow = () => {
      throwOnFailure = false
      return promise
    }
    return promise
  }

  const shell = ((strings: TemplateStringsArray, ...values: unknown[]) => run(strings, values, true)) as Shell
  shell.escape = quote
  shell.nothrow = () => ((strings: TemplateStringsArray, ...values: unknown[]) => run(strings, values, false)) as Shell
  return shell
}

async function execute(command: string, cwd: string, throwOnError: boolean): Promise<CommandResult> {
  const result = await new Promise<CommandResult>((resolve, reject) => {
    const child = spawn(command, {
      cwd,
      shell: process.env.SHELL || "/bin/sh",
      stdio: ["ignore", "pipe", "pipe"],
    })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8")
    child.stderr.setEncoding("utf8")
    child.stdout.on("data", (chunk) => { stdout += chunk })
    child.stderr.on("data", (chunk) => { stderr += chunk })
    child.on("error", reject)
    child.on("close", (exitCode) => resolve({ exitCode: exitCode ?? 1, stdout, stderr }))
  })
  if (throwOnError && result.exitCode !== 0) {
    throw new Error(`Command failed (${result.exitCode}): ${command}${result.stderr ? `\n${result.stderr}` : ""}`)
  }
  return result
}

function quote(value: string) {
  if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(value)) return value
  return `'${value.replaceAll("'", `'"'"'`)}'`
}
