// Device keys for rotating QR codes. Each phone keeps its own ECDSA P-256 key pair; the public key is
// registered with FairSeat and included in the door snapshot, so staff can verify a code offline.
const Device = {
  async keys(userId) {
    const k = `fs-device-${userId}`;
    const saved = localStorage.getItem(k);
    if (saved) {
      const { priv, pub, kid } = JSON.parse(saved);
      const privateKey = await crypto.subtle.importKey("jwk", priv, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
      return { privateKey, pub, kid };
    }
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const priv = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pub.x + pub.y));
    const kid = [...new Uint8Array(digest).slice(0, 6)].map((b) => b.toString(16).padStart(2, "0")).join("");
    localStorage.setItem(k, JSON.stringify({ priv, pub, kid }));
    return { privateKey: pair.privateKey, pub, kid };
  },

  async register(userId) {
    const { pub, kid } = await Device.keys(userId);
    await FS.api("/api/devices", { userId, kid, jwk: pub });
  },

  b64url(buf) {
    return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },

  /** QR payload: FS1.<event>.<tokenId>.<timeslot>.<kid>.<signature>; the time slot changes every 15 s. */
  async qrPayload(userId, event, tokenId) {
    const { privateKey, kid } = await Device.keys(userId);
    const slot = Math.floor(Date.now() / 15000) * 15;
    const msg = `${event.toLowerCase()}|${tokenId}|${slot}`;
    const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(msg));
    return `FS1.${event.toLowerCase()}.${tokenId}.${slot}.${kid}.${Device.b64url(sig)}`;
  },
};
