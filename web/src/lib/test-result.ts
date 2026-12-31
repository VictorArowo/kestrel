import type { ClaimOutcome, Point } from "@/lib/engine";
import type { Values } from "@/lib/recipes";

/** What the public tester answers with. */
export type TestResult = {
  recipe: string;
  values: Values;
  /** The start date asked for; the test may begin later if a symbol is younger. */
  asked: string;
  tries: number;
  sentence: string;
  result: ClaimOutcome;
  curves: { strategy: Point[]; benchmark: Point[] };
};
