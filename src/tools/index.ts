import { readFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { defineTool, type Tool } from "../tool";
import { evaluateExpression } from "./calculator";

/**
 * A small toolset over a bundled orders dataset.
 *
 * Chosen so the interesting questions need more than one call. "What did
 * customers in Lahore spend?" requires a search, then arithmetic over the
 * result. That is the behaviour worth demonstrating, and a single-tool demo
 * cannot show it.
 */

type Order = {
  id: string;
  customer: string;
  city: string;
  item: string;
  quantity: number;
  unit_price: number;
  total: number;
  date: string;
  status: string;
};

let cache: Order[] | null = null;

async function orders(): Promise<Order[]> {
  if (!cache) {
    const file = path.join(process.cwd(), "data", "orders.json");
    cache = JSON.parse(await readFile(file, "utf8")) as Order[];
  }
  return cache;
}

const searchOrders = defineTool({
  name: "search_orders",
  description:
    "Find orders matching any combination of filters. Returns matching orders with their totals. " +
    "Use this first for any question about who bought what, where, or for how much. " +
    "Omit a filter to leave it unconstrained.",
  parameters: z.object({
    city: z.string().optional().describe("City name, case-insensitive. e.g. Lahore"),
    customer: z.string().optional().describe("Full or partial customer name"),
    status: z.enum(["shipped", "pending", "cancelled"]).optional(),
    item: z.string().optional().describe("Full or partial product name"),
    min_total: z.number().optional().describe("Only orders at or above this total"),
  }),
  handler: async (args) => {
    const eq = (a: string | undefined, b: string) => !a || a.toLowerCase() === b.toLowerCase();
    const has = (a: string | undefined, b: string) => !a || b.toLowerCase().includes(a.toLowerCase());

    const rows = (await orders()).filter(
      (o) =>
        eq(args.city, o.city) &&
        has(args.customer, o.customer) &&
        eq(args.status, o.status) &&
        has(args.item, o.item) &&
        (args.min_total === undefined || o.total >= args.min_total),
    );

    // Returning the count alongside the rows saves the model a step and stops
    // it miscounting a long list, which is a thing models reliably do.
    return { count: rows.length, orders: rows };
  },
});

const getOrder = defineTool({
  name: "get_order",
  description: "Look up one order by its exact id, e.g. ORD-1004.",
  parameters: z.object({ id: z.string().describe("Order id, e.g. ORD-1004") }),
  handler: async ({ id }) => {
    const found = (await orders()).find((o) => o.id.toLowerCase() === id.toLowerCase());
    if (!found) throw new Error(`No order with id ${id}. Ids look like ORD-1001.`);
    return found;
  },
});

const listCities = defineTool({
  name: "list_cities",
  description: "List every city that appears in the order data, with how many orders each has.",
  parameters: z.object({}),
  handler: async () => {
    const counts = new Map<string, number>();
    for (const o of await orders()) counts.set(o.city, (counts.get(o.city) ?? 0) + 1);
    return Object.fromEntries([...counts].sort((a, b) => b[1] - a[1]));
  },
});

const calculate = defineTool({
  name: "calculate",
  description:
    "Evaluate an arithmetic expression. Supports + - * / % ^ and parentheses. " +
    "Use this for any sum or average rather than doing the arithmetic yourself.",
  parameters: z.object({
    expression: z.string().describe("e.g. (320 + 450 * 2) / 3"),
  }),
  handler: ({ expression }) => ({ expression, result: evaluateExpression(expression) }),
});

export const tools: Tool[] = [searchOrders, getOrder, listCities, calculate];
