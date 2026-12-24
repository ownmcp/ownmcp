export const mac = navigator.userAgent.includes("Mac");

export const keyStore = mac ? "keychain" : "keyring";
