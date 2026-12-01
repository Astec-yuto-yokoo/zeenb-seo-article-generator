// 機械チェックエージェント（LLMを使わない決定的チェック）
// - 出典ラベルとリンク先の不一致 / 古い年度の制度名 / 本文と表の金額の食い違い / 根拠注記のない最上級表現
// OpenAI を使わないため BaseProofreadingAgent を継承しない（APIキー未設定でも必ず動く）
import type { AgentResult, BaseAgent } from "./types";
import { runArticleFactLint } from "../../utils/articleFactLint";

export class DeterministicLintAgent implements BaseAgent {
  public name = "機械チェックエージェント";
  public type = "deterministic-lint" as const;
  public model = "gpt-5-nano" as const; // インターフェース互換のため（未使用）

  async execute(content: string): Promise<AgentResult> {
    const startTime = Date.now();
    try {
      const issues = runArticleFactLint(content);
      let penalty = 0;
      for (const issue of issues) {
        penalty += issue.severity === "critical" ? 25 : issue.severity === "major" ? 10 : 2;
      }
      console.log(`✅ ${this.name}: ${issues.length}件検出`);
      return {
        agentName: this.name,
        agentType: this.type,
        executionTime: Date.now() - startTime,
        score: Math.max(0, 100 - penalty),
        issues,
        suggestions: [],
        confidence: 95,
        status: "success",
      };
    } catch (error) {
      console.error(`❌ ${this.name}エラー:`, error);
      return {
        agentName: this.name,
        agentType: this.type,
        executionTime: Date.now() - startTime,
        score: 0,
        issues: [],
        suggestions: [],
        confidence: 0,
        status: "error",
        error: error instanceof Error ? error.message : "不明なエラー",
      };
    }
  }
}
