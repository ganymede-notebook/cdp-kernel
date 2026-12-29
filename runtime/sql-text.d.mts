export interface SqlRegion {
  kind: "code" | "comment" | "quoted" | "value";
  start: number;
  end: number;
  /** Where what is inside the delimiters begins and ends. */
  from: number;
  to: number;
  closed: boolean;
}
export function sqlRegions(text: string, options?: { values?: boolean }): SqlRegion[];
