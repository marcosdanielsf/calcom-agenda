import { describe, expect, it, vi } from "vitest";
import { retryOnGoogleRateLimit } from "../retryOnGoogleRateLimit";

const refusal = (status: number, reason: string) => ({
  response: { status, data: { error: { errors: [{ reason }] } } },
});

describe("retryOnGoogleRateLimit", () => {
  it("repete o limite de taxa e devolve o evento criado depois", async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(refusal(403, "rateLimitExceeded"))
      .mockRejectedValueOnce(refusal(429, "qualquer"))
      .mockResolvedValue("evento");
    const wait = vi.fn().mockResolvedValue(undefined);
    await expect(retryOnGoogleRateLimit(call, wait)).resolves.toBe("evento");
    expect(call).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls.reduce((sum, [ms]) => sum + ms, 0)).toBeLessThan(3000);
  });

  it("desiste na terceira recusa, com o erro do Google", async () => {
    const error = refusal(403, "userRateLimitExceeded");
    const call = vi.fn().mockRejectedValue(error);
    await expect(retryOnGoogleRateLimit(call, async () => undefined)).rejects.toBe(error);
    expect(call).toHaveBeenCalledTimes(3);
  });

  it("não repete o que pode ter gravado ou não se resolve esperando", async () => {
    for (const error of [
      refusal(500, "backendError"),
      refusal(403, "quotaExceeded"),
      refusal(403, "forbidden"),
      new Error("socket hang up"),
    ]) {
      const call = vi.fn().mockRejectedValue(error);
      await expect(retryOnGoogleRateLimit(call, async () => undefined)).rejects.toBe(error);
      expect(call).toHaveBeenCalledTimes(1);
    }
  });
});
