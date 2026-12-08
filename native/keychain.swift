import Foundation
import Security

guard CommandLine.arguments.count == 3 else { exit(1) }
let action = CommandLine.arguments[1]
let id = CommandLine.arguments[2]
let query: [String: Any] = [kSecClass as String: kSecClassGenericPassword,
  kSecAttrService as String: "com.codeai.ops-prototype", kSecAttrAccount as String: id]
switch action {
case "get":
  var request = query
  request[kSecReturnData as String] = true
  var result: CFTypeRef?
  guard SecItemCopyMatching(request as CFDictionary, &result) == errSecSuccess,
        let data = result as? Data else { exit(1) }
  print(data.base64EncodedString())
case "set":
  guard let line = readLine(), let data = Data(base64Encoded: line) else { exit(1) }
  var request = query
  request[kSecValueData as String] = data
  guard SecItemAdd(request as CFDictionary, nil) == errSecSuccess else { exit(1) }
case "delete":
  let status = SecItemDelete(query as CFDictionary)
  guard status == errSecSuccess || status == errSecItemNotFound else { exit(1) }
default: exit(1)
}
