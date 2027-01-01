import { useId } from "react";
import { DEFAULT_RETRY_POLICY, type RetryPolicyConfig } from "../../runtime/llm-errors.mjs";
import css from "./ModelsSection.module.css";

export function RetryPolicyEditor({ value, onChange, disabled = false }: {
  value?: RetryPolicyConfig;
  onChange: (value: RetryPolicyConfig | undefined) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return <div className={css.field} role="group" aria-label="错误重试设置">
    <div className={css.modelAdvanced}>
      <label className={css.field}>
        <span className={css.fieldLabel}>错误重试策略</span>
        <select className={`${css.input} ${css.selectInput}`} value={value?.mode ?? "default"} disabled={disabled} aria-describedby={`${id}-hint`} onChange={event => {
          const mode = event.target.value;
          if (mode === "default") onChange(undefined);
          else if (mode === "always") onChange({ mode, ...(value?.backoff ? { backoff: value.backoff } : {}) });
          else onChange({ ...value, mode: "normal", maxRetries: value?.mode === "normal" ? value.maxRetries : DEFAULT_RETRY_POLICY.maxRetries });
        }}>
          <option value="default">默认（临时错误）</option>
          <option value="normal">临时错误</option>
          <option value="always">所有错误</option>
        </select>
      </label>
      {value?.mode === "normal" && <label className={css.field}>
        <span className={css.fieldLabel}>最大重试次数</span>
        <input className={css.input} type="number" min="0" max={Number.MAX_SAFE_INTEGER} step="1" value={Number.isNaN(value.maxRetries) ? "" : value.maxRetries ?? DEFAULT_RETRY_POLICY.maxRetries} disabled={disabled} aria-describedby={`${id}-hint`} onChange={event => onChange({ ...value, maxRetries: event.target.valueAsNumber })} />
      </label>}
    </div>
    <p className={css.advancedHint} id={`${id}-hint`}>
      适用于此提供商的所有模型。{value?.mode === "always"
        ? "所有模型请求错误都会持续重试，直到成功或点击停止。"
        : value?.mode === "normal"
          ? "仅对网络、限流等临时错误重试；0 表示不自动重试。"
          : `仅对网络、限流等临时错误重试，默认最多 ${DEFAULT_RETRY_POLICY.maxRetries} 次。`}
    </p>
  </div>;
}
