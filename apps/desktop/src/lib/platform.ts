export const mac = navigator.userAgent.includes("Mac");

export const thisDevice = mac ? "this Mac" : "this device";

export const windows = navigator.userAgent.includes("Windows");

export const keyStore = mac ? "keychain" : windows ? "Credential Manager" : "keyring";

export const yourKeyStore = windows ? keyStore : `your ${keyStore}`;

export const YourKeyStore = windows ? keyStore : `Your ${keyStore}`;
