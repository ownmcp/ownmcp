const highEntropy = ["architecture", "bitness", "brands", "formFactors", "fullVersionList", "mobile", "model", "platform", "platformVersion", "uaFullVersion", "wow64"];

const valuesHere = async () => ({
  "user agent": navigator.userAgent,
  platform: navigator.platform,
  languages: [...navigator.languages],
  "client hints": (await navigator.userAgentData?.getHighEntropyValues(highEntropy)) ?? null,
  brands: navigator.userAgentData?.brands.map(({ brand }) => brand) ?? null,
  webdriver: navigator.webdriver ?? null,
});
