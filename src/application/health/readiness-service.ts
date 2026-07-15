import type { DependencyProbe } from "../ports/dependency-probe.js";

export type ReadinessResult = Readonly<{ status: "ready" }> | Readonly<{ status: "not_ready" }>;

export class ReadinessService {
  public constructor(private readonly dependency: DependencyProbe) {}

  public async evaluate(): Promise<ReadinessResult> {
    try {
      await this.dependency.check();
      return { status: "ready" };
    } catch {
      return { status: "not_ready" };
    }
  }
}
