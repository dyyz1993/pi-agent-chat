/**
 * @vitest-environment happy-dom
 *
 * 登录页只能回填用户自己存过的 token。以前没存过时预填 demo-test-token——那正是部署机
 * 在用的真 token（2026-12-01 用户："token 预登录页干掉"）。
 */
import { cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LoginPage } from "../../../src/mainview/components/LoginPage";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

beforeEach(() => {
  localStorage.clear();
});

describe("LoginPage — token prefill", () => {
  it("leaves the input empty (and Connect disabled) when no token was ever stored", () => {
    const { container } = render(<LoginPage onLogin={vi.fn()} />);

    const input = container.querySelector<HTMLInputElement>("#auth-token");
    expect(input?.value).toBe("");
    expect(container.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(
      true,
    );
  });

  it("prefills only the token the user previously stored", () => {
    localStorage.setItem("rpc-auth-token", "  my-own-token  ");

    const { container } = render(<LoginPage onLogin={vi.fn()} />);

    expect(container.querySelector<HTMLInputElement>("#auth-token")?.value).toBe("my-own-token");
  });
});
