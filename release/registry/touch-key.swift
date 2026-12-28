import CryptoKit
import Foundation
import LocalAuthentication
import Security

func fail(_ text: String) -> Never {
    FileHandle.standardError.write(Data("\(text)\n".utf8))
    exit(1)
}

let arguments = CommandLine.arguments
#if OPEN_KEYS
let rule: SecAccessControlCreateFlags = [.privateKeyUsage]
#else
let rule: SecAccessControlCreateFlags = [.privateKeyUsage, .biometryCurrentSet]
#endif
guard arguments.count >= 4, SecureEnclave.isAvailable else { fail("usage: touch-key create|sign <key> <file> [<signature>], on a Mac with a Secure Enclave") }
let key = URL(fileURLWithPath: arguments[2])
let file = URL(fileURLWithPath: arguments[3])

do {
    switch arguments[1] {
    case "create":
        guard let access = SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleWhenUnlockedThisDeviceOnly, rule, nil) else { fail("no access control") }
        let made = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
        try made.dataRepresentation.write(to: key, options: .withoutOverwriting)
        try Data("\(made.publicKey.pemRepresentation)\n".utf8).write(to: file, options: .withoutOverwriting)
    case "sign" where arguments.count == 5:
        let body = try Data(contentsOf: file)
        let context = LAContext()
        context.localizedReason = "sign \(file.lastPathComponent), SHA-256 \(SHA256.hash(data: body).prefix(4).map { String(format: "%02x", $0) }.joined())"
        let held = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: Data(contentsOf: key), authenticationContext: context)
        try held.signature(for: body).derRepresentation.write(to: URL(fileURLWithPath: arguments[4]))
    default: fail("unknown command")
    }
} catch { fail("refused: \(error)") }
