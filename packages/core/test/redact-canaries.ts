export type Canary = {
  readonly kind: "sessionCookie" | "authorization" | "csrf" | "token" | "jws" | "jwe" | "shortCookie" | "setCookie";
  readonly value: string;
  readonly encoded: ReadonlyArray<string>;
};

export const canaries: ReadonlyArray<Canary> = [
  { kind: "sessionCookie", value: "canary-session?~+/7f3a9c", encoded: ["canary-session%3F~%2B%2F7f3a9c", "canary-session%3f~%2b%2f7f3a9c", "Y2FuYXJ5LXNlc3Npb24/fisvN2YzYTlj", "Y2FuYXJ5LXNlc3Npb24_fisvN2YzYTlj"] },
  { kind: "authorization", value: "Digest canary-response-5b1e>>??", encoded: ["Digest%20canary-response-5b1e%3E%3E%3F%3F", "Digest%20canary-response-5b1e%3e%3e%3f%3f", "RGlnZXN0IGNhbmFyeS1yZXNwb25zZS01YjFlPj4/Pw==", "RGlnZXN0IGNhbmFyeS1yZXNwb25zZS01YjFlPj4/Pw", "RGlnZXN0IGNhbmFyeS1yZXNwb25zZS01YjFlPj4_Pw==", "RGlnZXN0IGNhbmFyeS1yZXNwb25zZS01YjFlPj4_Pw"] },
  { kind: "csrf", value: "ajax:canary-csrf-880?~>", encoded: ["ajax%3Acanary-csrf-880%3F~%3E", "ajax%3acanary-csrf-880%3f~%3e", "YWpheDpjYW5hcnktY3NyZi04ODA/fj4=", "YWpheDpjYW5hcnktY3NyZi04ODA/fj4", "YWpheDpjYW5hcnktY3NyZi04ODA_fj4=", "YWpheDpjYW5hcnktY3NyZi04ODA_fj4"] },
  { kind: "token", value: "canary_token_4c2f~~??81d0", encoded: ["canary_token_4c2f~~%3F%3F81d0", "canary_token_4c2f~~%3f%3f81d0", "Y2FuYXJ5X3Rva2VuXzRjMmZ+fj8/ODFkMA==", "Y2FuYXJ5X3Rva2VuXzRjMmZ+fj8/ODFkMA", "Y2FuYXJ5X3Rva2VuXzRjMmZ-fj8_ODFkMA==", "Y2FuYXJ5X3Rva2VuXzRjMmZ-fj8_ODFkMA"] },
  { kind: "jws", value: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJjYW5hcnktandzIn0.Y2FuYXJ5LXNpZ25hdHVyZS1ieXRlcw", encoded: ["ZXlKaGJHY2lPaUpJVXpJMU5pSXNJblI1Y0NJNklrcFhWQ0o5LmV5SnpkV0lpT2lKallXNWhjbmt0YW5kekluMC5ZMkZ1WVhKNUxYTnBaMjVoZEhWeVpTMWllWFJsY3c=", "ZXlKaGJHY2lPaUpJVXpJMU5pSXNJblI1Y0NJNklrcFhWQ0o5LmV5SnpkV0lpT2lKallXNWhjbmt0YW5kekluMC5ZMkZ1WVhKNUxYTnBaMjVoZEhWeVpTMWllWFJsY3c"] },
  { kind: "jwe", value: "eyJhbGciOiJkaXIiLCJlbmMiOiJBMjU2R0NNIn0..Y2FuYXJ5LWl2LTEy.Y2FuYXJ5LWp3ZS1jaXBoZXJ0ZXh0.Y2FuYXJ5LWp3ZS10YWcxNg", encoded: ["ZXlKaGJHY2lPaUprYVhJaUxDSmxibU1pT2lKQk1qVTJSME5OSW4wLi5ZMkZ1WVhKNUxXbDJMVEV5LlkyRnVZWEo1TFdwM1pTMWphWEJvWlhKMFpYaDAuWTJGdVlYSjVMV3AzWlMxMFlXY3hOZw==", "ZXlKaGJHY2lPaUprYVhJaUxDSmxibU1pT2lKQk1qVTJSME5OSW4wLi5ZMkZ1WVhKNUxXbDJMVEV5LlkyRnVZWEo1TFdwM1pTMWphWEJvWlhKMFpYaDAuWTJGdVlYSjVMV3AzWlMxMFlXY3hOZw"] },
  { kind: "shortCookie", value: "canary15-?~+/ab", encoded: ["canary15-%3F~%2B%2Fab", "canary15-%3f~%2b%2fab", "Y2FuYXJ5MTUtP34rL2Fi"] },
  { kind: "setCookie", value: "canary-set-cookie-e90b?>~/", encoded: ["canary-set-cookie-e90b%3F%3E~%2F", "canary-set-cookie-e90b%3f%3e~%2f", "Y2FuYXJ5LXNldC1jb29raWUtZTkwYj8+fi8=", "Y2FuYXJ5LXNldC1jb29raWUtZTkwYj8+fi8", "Y2FuYXJ5LXNldC1jb29raWUtZTkwYj8-fi8=", "Y2FuYXJ5LXNldC1jb29raWUtZTkwYj8-fi8"] },
];

export const canary = (kind: Canary["kind"]): string => {
  const found = canaries.find((entry) => entry.kind === kind);
  if (found === undefined) throw new Error(`No canary ${kind}.`);
  return found.value;
};

export const leaks = (text: string): ReadonlyArray<string> => canaries.flatMap(({ value, encoded }) => [value, ...encoded]).filter((spelling) => text.includes(spelling));
