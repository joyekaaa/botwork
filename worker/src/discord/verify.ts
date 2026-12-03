function hexToBytes(hex: string, expectedBytes: number): Uint8Array | null {
  if (typeof hex !== "string" || hex.length !== expectedBytes * 2 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const bytes = new Uint8Array(expectedBytes);
  for (let i = 0; i < expectedBytes; i += 1) {
    bytes[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/** Verify a Discord HTTP Interaction Ed25519 signature using native Web Crypto. */
export async function verifyDiscordSignature(
  rawBody: string,
  signatureHex: string,
  timestamp: string,
  publicKeyHex: string,
): Promise<boolean> {
  if (typeof rawBody !== "string" || typeof timestamp !== "string" || timestamp.length === 0) {
    return false;
  }

  const signatureBytes = hexToBytes(signatureHex, 64);
  const publicKeyBytes = hexToBytes(publicKeyHex, 32);
  if (!signatureBytes || !publicKeyBytes) {
    return false;
  }

  try {
    const key = await crypto.subtle.importKey(
      "raw",
      publicKeyBytes,
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    const payload = new TextEncoder().encode(timestamp + rawBody);
    return await crypto.subtle.verify("Ed25519", key, signatureBytes, payload);
  } catch {
    return false;
  }
}
