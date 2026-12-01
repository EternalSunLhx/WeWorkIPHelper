"use client";

import { useEffect, useState, type ComponentPropsWithRef } from "react";

type SecretInputProps = Omit<ComponentPropsWithRef<"input">, "type" | "value" | "defaultValue"> & {
  value: string;
  visibilityLabel: string;
};

/** Reveals only the value currently entered in this control; never requests saved secrets. */
export function SecretInput({ value, visibilityLabel, disabled, className, ...inputProps }: SecretInputProps) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!value || disabled) setVisible(false);
  }, [value, disabled]);

  const action = `${visible ? "隐藏" : "显示"}${visibilityLabel}`;

  return <span className="secret-input" onBlur={(event) => {
    if (!event.currentTarget.contains(event.relatedTarget)) setVisible(false);
  }}>
    <input {...inputProps} className={className} disabled={disabled} value={value} type={visible ? "text" : "password"} />
    <button className="secret-toggle" type="button" disabled={disabled} aria-label={action} aria-pressed={visible} aria-controls={inputProps.id} title={action} onClick={() => setVisible((current) => !current)}>
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
        {visible ? <><path d="m3 3 18 18M10.6 10.6a2 2 0 0 0 2.8 2.8" /><path d="M9.9 4.3A10.8 10.8 0 0 1 12 4c6 0 10 8 10 8a18.7 18.7 0 0 1-3.2 4.1M6.5 6.5A22 22 0 0 0 2 12s4 8 10 8a11.2 11.2 0 0 0 5.5-1.5" /></> : <><path d="M2 12s4-8 10-8 10 8 10 8-4 8-10 8S2 12 2 12Z" /><circle cx="12" cy="12" r="3" /></>}
      </svg>
    </button>
  </span>;
}
