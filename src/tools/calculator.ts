/**
 * A small arithmetic evaluator.
 *
 * Deliberately not `eval()` or `new Function()`. This string comes from a
 * language model, which means it comes from whatever was on the web page the
 * model just read. Handing that to a JavaScript interpreter is remote code
 * execution with extra steps, and "the model probably would not" is not a
 * security control.
 *
 * Recursive descent over a tiny grammar:
 *
 *   expression = term (("+" | "-") term)*
 *   term       = power (("*" | "/" | "%") power)*
 *   power      = unary ("^" power)?          // right-associative
 *   unary      = "-"? primary
 *   primary    = number | "(" expression ")"
 */

export function evaluateExpression(input: string): number {
  const tokens = tokenize(input);
  let pos = 0;

  const peek = () => tokens[pos];
  const eat = (value: string) => {
    if (peek() === value) {
      pos++;
      return true;
    }
    return false;
  };

  function expression(): number {
    let left = term();
    for (;;) {
      if (eat("+")) left += term();
      else if (eat("-")) left -= term();
      else return left;
    }
  }

  function term(): number {
    let left = power();
    for (;;) {
      if (eat("*")) left *= power();
      else if (eat("/")) {
        const right = power();
        if (right === 0) throw new Error("division by zero");
        left /= right;
      } else if (eat("%")) {
        const right = power();
        if (right === 0) throw new Error("division by zero");
        left %= right;
      } else return left;
    }
  }

  function power(): number {
    const base = unary();
    // Right-associative, so 2^3^2 is 2^(3^2) as in normal maths notation.
    return eat("^") ? base ** power() : base;
  }

  function unary(): number {
    if (eat("-")) return -unary();
    if (eat("+")) return unary();
    return primary();
  }

  function primary(): number {
    const token = peek();
    if (token === undefined) throw new Error("unexpected end of expression");

    if (eat("(")) {
      const value = expression();
      if (!eat(")")) throw new Error("missing closing parenthesis");
      return value;
    }

    const n = Number(token);
    if (!Number.isFinite(n)) throw new Error(`unexpected token "${token}"`);
    pos++;
    return n;
  }

  const result = expression();
  if (pos < tokens.length) throw new Error(`unexpected token "${tokens[pos]}"`);
  if (!Number.isFinite(result)) throw new Error("result is not a finite number");

  // Kill floating-point dust: 0.1 + 0.2 should read as 0.3, not 0.30000000000000004.
  return Math.round(result * 1e9) / 1e9;
}

function tokenize(input: string): string[] {
  const tokens: string[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i]!;

    if (/\s/.test(ch) || ch === ",") {
      i++;
      continue;
    }

    if ("+-*/%^()".includes(ch)) {
      tokens.push(ch);
      i++;
      continue;
    }

    if (/[0-9.]/.test(ch)) {
      let j = i;
      while (j < input.length && /[0-9._]/.test(input[j]!)) j++;
      const raw = input.slice(i, j).replace(/_/g, "");
      if (!/^\d*\.?\d+$|^\d+\.$/.test(raw)) throw new Error(`bad number "${raw}"`);
      tokens.push(raw);
      i = j;
      continue;
    }

    throw new Error(`illegal character "${ch}" in expression`);
  }

  if (tokens.length === 0) throw new Error("empty expression");
  return tokens;
}
