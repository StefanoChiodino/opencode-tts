export function stripJsonComments(value: string) {
  let result = ""
  let quote = false
  let escaped = false

  for (let index = 0; index < value.length; index++) {
    const character = value[index]
    if (quote) {
      result += character
      if (escaped) escaped = false
      else if (character === "\\") escaped = true
      else if (character === '"') quote = false
      continue
    }

    if (character === '"') {
      quote = true
      result += character
      continue
    }
    if (character === "/" && value[index + 1] === "/") {
      while (index < value.length && value[index] !== "\n") index++
      result += "\n"
      continue
    }
    if (character === "/" && value[index + 1] === "*") {
      const end = value.indexOf("*/", index + 2)
      index = end === -1 ? value.length : end + 1
      continue
    }
    result += character
  }

  return result
}
