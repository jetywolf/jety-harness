import { JetyError } from "../util/errors.js";

interface Token { type: "number" | "identifier" | "operator" | "paren" | "comma"; value: string }

const functions: Record<string, (...values: number[]) => number> = {
  abs: Math.abs,
  acos: Math.acos,
  asin: Math.asin,
  atan: Math.atan,
  ceil: Math.ceil,
  cos: Math.cos,
  exp: Math.exp,
  floor: Math.floor,
  log: Math.log,
  log10: Math.log10,
  max: Math.max,
  min: Math.min,
  pow: Math.pow,
  round: Math.round,
  sign: Math.sign,
  sin: Math.sin,
  sqrt: Math.sqrt,
  tan: Math.tan,
};
const constants: Record<string, number> = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

function tokenize(expression: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < expression.length) {
    const rest = expression.slice(index);
    const whitespace = /^\s+/.exec(rest);
    if (whitespace) { index += whitespace[0].length; continue; }
    const number = /^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i.exec(rest);
    if (number) { tokens.push({ type: "number", value: number[0] }); index += number[0].length; continue; }
    const identifier = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (identifier) { tokens.push({ type: "identifier", value: identifier[0].toLowerCase() }); index += identifier[0].length; continue; }
    const char = expression[index]!;
    if ("+-*/%^".includes(char)) tokens.push({ type: "operator", value: char });
    else if ("()".includes(char)) tokens.push({ type: "paren", value: char });
    else if (char === ",") tokens.push({ type: "comma", value: char });
    else throw new JetyError("INVALID_EXPRESSION", `Unexpected character at ${index}: ${char}`, { status: 400 });
    index += 1;
  }
  return tokens;
}

export function evaluateExpression(expression: string, variables: Record<string, number> = {}): number {
  const tokens = tokenize(expression);
  let cursor = 0;
  const peek = (): Token | undefined => tokens[cursor];
  const take = (): Token => tokens[cursor++]!;

  const parsePrimary = (): number => {
    const token = take();
    if (!token) throw new JetyError("INVALID_EXPRESSION", "Unexpected end of expression", { status: 400 });
    if (token.type === "number") return Number(token.value);
    if (token.type === "operator" && (token.value === "+" || token.value === "-")) {
      const value = parsePrimary();
      return token.value === "-" ? -value : value;
    }
    if (token.type === "paren" && token.value === "(") {
      const value = parseAdditive();
      const close = take();
      if (close?.type !== "paren" || close.value !== ")") throw new JetyError("INVALID_EXPRESSION", "Missing closing parenthesis", { status: 400 });
      return value;
    }
    if (token.type === "identifier") {
      if (peek()?.type === "paren" && peek()?.value === "(") {
        take();
        const args: number[] = [];
        if (!(peek()?.type === "paren" && peek()?.value === ")")) {
          while (true) {
            args.push(parseAdditive());
            if (peek()?.type === "comma") { take(); continue; }
            break;
          }
        }
        const close = take();
        if (close?.type !== "paren" || close.value !== ")") throw new JetyError("INVALID_EXPRESSION", `Missing closing parenthesis for ${token.value}`, { status: 400 });
        const fn = functions[token.value];
        if (!fn) throw new JetyError("INVALID_EXPRESSION", `Unknown function: ${token.value}`, { status: 400 });
        return fn(...args);
      }
      const value = variables[token.value] ?? constants[token.value];
      if (value === undefined) throw new JetyError("INVALID_EXPRESSION", `Unknown variable: ${token.value}`, { status: 400 });
      return value;
    }
    throw new JetyError("INVALID_EXPRESSION", `Unexpected token: ${token.value}`, { status: 400 });
  };

  const parsePower = (): number => {
    let left = parsePrimary();
    if (peek()?.type === "operator" && peek()?.value === "^") { take(); left **= parsePower(); }
    return left;
  };
  const parseMultiplicative = (): number => {
    let value = parsePower();
    while (peek()?.type === "operator" && ["*", "/", "%"].includes(peek()!.value)) {
      const operator = take().value;
      const right = parsePower();
      if ((operator === "/" || operator === "%") && right === 0) throw new JetyError("DIVISION_BY_ZERO", "Division by zero", { status: 400 });
      value = operator === "*" ? value * right : operator === "/" ? value / right : value % right;
    }
    return value;
  };
  const parseAdditive = (): number => {
    let value = parseMultiplicative();
    while (peek()?.type === "operator" && ["+", "-"].includes(peek()!.value)) {
      const operator = take().value;
      const right = parseMultiplicative();
      value = operator === "+" ? value + right : value - right;
    }
    return value;
  };

  const result = parseAdditive();
  if (cursor !== tokens.length) throw new JetyError("INVALID_EXPRESSION", `Unexpected token: ${tokens[cursor]!.value}`, { status: 400 });
  if (!Number.isFinite(result)) throw new JetyError("NON_FINITE_RESULT", "Expression produced a non-finite result", { status: 400 });
  return result;
}
