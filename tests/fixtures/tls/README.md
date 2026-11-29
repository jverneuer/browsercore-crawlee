# TLS test fixtures

`localhost-cert.pem` / `localhost-key.pem` and `localhost-2-cert.pem` /
`localhost-2-key.pem` are locally generated, SELF-SIGNED, test-only
fixtures: the keys are not secret, the certificates are not trusted by
anything outside this test suite, and neither pair must ever be trusted or
reused outside `tests/`. They present SAN `DNS:localhost` only; the two
pairs use different keys (differing SHA-256 fingerprints), which is what
the anchored-verification tests distinguish.

Regenerate both pairs (3-year validity) with:

```sh
cd tests/fixtures/tls
cat > san.cnf <<'EOF'
[req]
distinguished_name = dn
x509_extensions = v3
prompt = no
[dn]
CN = localhost
[v3]
subjectAltName = DNS:localhost
basicConstraints = CA:TRUE
keyUsage = digitalSignature, keyCertSign
EOF
/opt/homebrew/opt/openssl@3/bin/openssl req -x509 -newkey rsa:2048 \
    -keyout localhost-key.pem -out localhost-cert.pem \
    -days 1095 -nodes -config san.cnf
/opt/homebrew/opt/openssl@3/bin/openssl req -x509 -newkey rsa:2048 \
    -keyout localhost-2-key.pem -out localhost-2-cert.pem \
    -days 1095 -nodes -config san.cnf
rm san.cnf
```
