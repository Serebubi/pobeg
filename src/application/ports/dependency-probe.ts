export interface DependencyProbe {
  check(): Promise<void>;
}
