#include <stddef.h>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#else
#include <unistd.h>
#if defined(__APPLE__)
#include <sys/random.h>
#endif
#endif

unsigned long rng_get_bytes(unsigned char *out, unsigned long outlen, void (*callback)(void)) {
  (void)callback;
  if (out == NULL) return 0;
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
