#include <stddef.h>
#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#else
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/random.h>
#endif
#endif

static int entropy_fault(void) {
#ifdef CARRIER_ENTROPY_FAULT_SWITCH
  const char *fault = getenv("CARRIER_ENTROPY_FAULT");
  return fault != NULL && fault[0] == '1';
#else
  return 0;
#endif
}

unsigned long rng_get_bytes(unsigned char *out, unsigned long outlen, void (*callback)(void)) {
  (void)callback;
  if (out == NULL || entropy_fault()) return 0;
#ifdef _WIN32
  if (BCryptGenRandom(NULL, out, (ULONG)outlen, BCRYPT_USE_SYSTEM_PREFERRED_RNG) != 0) return 0;
  return outlen;
#else
  unsigned long filled = 0;
  while (filled < outlen) {
    size_t chunk = outlen - filled > 256 ? 256 : outlen - filled;
    if (getentropy(out + filled, chunk) != 0) return 0;
    filled += chunk;
  }
  return outlen;
#endif
}
