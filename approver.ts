/**
 * QQ 远程审批：
 * - 每个待审批请求生成编号，发到 QQ，等用户回复「同意/拒绝 N」或「停止」。
 * - register 返回一个 Promise，QQ 回复后 resolve 决策。
 * - remember 记忆：会话内同意/拒绝某工具后，同类工具不再询问。
 */
export type ApproveDecision = "allow" | "block" | "terminate";

interface PendingApproval {
  summary: string;
  timer: ReturnType<typeof setTimeout>;
  resolve: (decision: ApproveDecision) => void;
}

export class Approver {
  private pending = new Map<number, PendingApproval>();
  private rememberMap = new Map<string, ApproveDecision>();
  private nextSeq = 1;

  constructor(private timeoutMs: number) {}

  /** 会话内是否已记住某工具的决策 */
  isRemembered(toolName: string): ApproveDecision | undefined {
    return this.rememberMap.get(toolName);
  }

  register(
    summary: string,
    onTimeout?: () => void,
  ): { seq: number; done: Promise<ApproveDecision> } {
    const seq = this.nextSeq++;
    const done = new Promise<ApproveDecision>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(seq);
        resolve("block");
        onTimeout?.();
      }, this.timeoutMs);
      this.pending.set(seq, { summary, timer, resolve });
    });
    return { seq, done };
  }

  render(seq: number): string {
    const item = this.pending.get(seq);
    return [
      `[审批 #${seq}] ${item?.summary ?? ""}`,
      `回复「同意 ${seq}」批准，「拒绝 ${seq}」拒绝，「停止」终止本轮。`,
    ].join("\n");
  }

  parseReply(text: string): { decision: ApproveDecision; seq?: number } | null {
    const t = text.trim();
    if (/^停止$/.test(t)) return { decision: "terminate" };
    const m = /^(同意|拒绝)\s*(\d+)$/.exec(t);
    if (!m) return null;
    return { decision: m[1] === "同意" ? "allow" : "block", seq: Number(m[2]) };
  }

  confirm(seq: number, decision: ApproveDecision): boolean {
    const item = this.pending.get(seq);
    if (!item) return false;
    clearTimeout(item.timer);
    this.pending.delete(seq);
    item.resolve(decision);
    return true;
  }

  /** 终止所有待审批请求（「停止」） */
  terminateAll(): number {
    let count = 0;
    for (const [seq, item] of [...this.pending]) {
      clearTimeout(item.timer);
      this.pending.delete(seq);
      item.resolve("terminate");
      count++;
    }
    return count;
  }

  remember(toolName: string, decision: ApproveDecision) {
    this.rememberMap.set(toolName, decision);
  }

  reset() {
    this.rememberMap.clear();
  }
}
