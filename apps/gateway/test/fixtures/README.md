仅用于自动测试的证书与私钥，不用于任何真实网关。

- `cert.pem` / `key.pem`：一张自签名证书，测试模式（`tls: 'static'`）的网关直接用它；客户端测试里用来验证"不是 Let's Encrypt 签发的证书一律拒绝"。
- `le/`：模拟 Let's Encrypt 为 IP 签发的证书，见 `le/README.md`。
