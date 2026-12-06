// Node上の単体テストにはworkerdの名前付きエントリーポイントの親クラスがない。
export class WorkerEntrypoint<Env> {
  constructor(protected ctx: ExecutionContext, protected env: Env) { }
}
