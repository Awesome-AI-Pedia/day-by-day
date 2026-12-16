import CryptoKit
import Foundation
import LocalAuthentication
import Security

// The enclave exports only a device-bound encrypted representation. This file
// contains neither the note key nor a key capable of unwrapping it on its own.
private struct LocalEnvelope: Codable {
    let enclave: Data
    let peer: Data
    let sealed: Data
}

private typealias EnclaveKey = SecureEnclave.P256.KeyAgreement.PrivateKey

private func wrappingKey(_ key: EnclaveKey, peer: Data, vault: Data) throws -> SymmetricKey {
    let publicKey = try P256.KeyAgreement.PublicKey(x963Representation: peer)
    let shared = try key.sharedSecretFromKeyAgreement(with: publicKey)
    return shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: vault,
        sharedInfo: Data("app.rili.calendar.touch.v1".utf8), outputByteCount: 32)
}

// Called only on a blocking worker. Each operation uses a fresh authentication
// context. The enclave enforces biometric access even if this file is copied.
@_cdecl("rili_vault_touch")
public func touch(_ source: UnsafeRawPointer?, _ fingerprint: UnsafePointer<UInt8>,
                  _ key: UnsafeMutablePointer<UInt8>,
                  _ readKey: @convention(c) (UnsafeRawPointer, UnsafeMutablePointer<UInt8>) -> Int32) -> Int32 {
    let context = LAContext()
    defer { context.invalidate() }
    context.localizedFallbackTitle = ""
    context.localizedReason = source != nil ? "为月历记事本启用 Touch ID" : "解锁月历记事本"
    guard SecureEnclave.isAvailable,
          context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: nil),
          context.biometryType == .touchID else { return 1 }

    let vault = Data(bytes: fingerprint, count: 32)
    let name = vault.map { String(format: "%02x", $0) }.joined()
    let files = FileManager.default
    do {
        let root = try files.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                 appropriateFor: nil, create: source != nil)
            .appendingPathComponent("app.rili.calendar/TouchID", isDirectory: true)
        let url = root.appendingPathComponent(name)
        if let source = source {
            guard let access = SecAccessControlCreateWithFlags(nil,
                kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
                [.privateKeyUsage, .biometryCurrentSet], nil) else { return 1 }
            let deviceKey = try EnclaveKey(accessControl: access, authenticationContext: context)
            let peer = P256.KeyAgreement.PrivateKey().publicKey.x963Representation
            let wrapping = try wrappingKey(deviceKey, peer: peer, vault: vault)
            // Only request the note key after the prompt. A lock during the
            // dialog invalidates enrollment without keeping an extra copy.
            guard readKey(source, key) == 0 else { return 4 }
            let plain = UnsafeRawBufferPointer(start: key, count: 32)
            guard let sealed = try AES.GCM.seal(plain, using: wrapping, authenticating: vault).combined
                else { return 3 }
            key.update(repeating: 0, count: 32)
            let envelope = LocalEnvelope(enclave: deviceKey.dataRepresentation, peer: peer, sealed: sealed)
            try files.createDirectory(at: root, withIntermediateDirectories: true,
                                      attributes: [.posixPermissions: 0o700])
            try JSONEncoder().encode(envelope).write(to: url, options: .atomic)
        } else {
            guard files.fileExists(atPath: url.path) else { return 2 }
            let envelope = try JSONDecoder().decode(LocalEnvelope.self, from: Data(contentsOf: url))
            let deviceKey = try EnclaveKey(dataRepresentation: envelope.enclave, authenticationContext: context)
            let wrapping = try wrappingKey(deviceKey, peer: envelope.peer, vault: vault)
            let box = try AES.GCM.SealedBox(combined: envelope.sealed)
            var plain = try AES.GCM.open(box, using: wrapping, authenticating: vault)
            defer { plain.resetBytes(in: 0..<plain.count) }
            guard plain.count == 32 else { return 3 }
            plain.copyBytes(to: key, count: 32)
        }
        return 0
    } catch {
        return 3
    }
}
