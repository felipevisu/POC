# POC mTLS

Um frontend chama o BFF, que chama a API usando mTLS. O Nginx valida o certificado do BFF e a API decide quem tem permissão.

**Navegador** → *HTTP local + login* → **BFF** → *mTLS* → **Nginx** → *HTTP em rede interna* → **API**

| Pergunta | Quem responde |
|---|---|
| O usuário está logado? | BFF |
| Esse certificado é válido? | Nginx |
| Esse cliente pode fazer isso? | API |

**Requisitos:** OpenSSL e Docker.

## Estrutura

```text
mtls/
├── docker-compose.yml
├── readme.md
├── api/          api.js
├── bff/          bff.js e public/index.html
├── nginx/        nginx.conf
└── certs/
    ├── ca/       raiz e intermediária
    ├── nginx/    certificado do servidor e client-ca-chain.crt
    ├── bff/      certificado do cliente permitido
    └── partner/  certificado do cliente sem permissão
```

Rode os comandos em ordem, **sempre a partir da pasta `mtls`**. Para começar do zero, crie antes as pastas dos certificados:

```bash
mkdir -p certs/ca certs/nginx certs/bff certs/partner
```

> Não repita as partes 1 e 2 se a CA já existe. Isso cria uma CA nova, e os certificados emitidos pela anterior deixam de valer.

Cadeia: **Root CA** → assina → **Intermediate CA** → assina → **Nginx**, **BFF** e **Partner**

## 1. Root CA

### 1.1 Criar a chave e o certificado

Gera `root-ca.key` e `root-ca.crt`.

```bash
openssl req -x509 -newkey rsa:4096 -nodes -sha256 -days 3650 -keyout certs/ca/root-ca.key -out certs/ca/root-ca.crt -subj "/CN=POC Root CA" -addext "keyUsage=critical,keyCertSign,cRLSign"
```

### 1.2 Conferir

```bash
openssl x509 -in certs/ca/root-ca.crt -noout -subject -issuer -dates -ext basicConstraints
```

Esperado: `subject` igual a `issuer`, e `CA:TRUE`.

## 2. Intermediate CA

### 2.1 Criar a chave e o pedido (CSR)

Gera `intermediate-ca.key` e `intermediate-ca.csr`.

```bash
openssl req -newkey rsa:4096 -nodes -sha256 -keyout certs/ca/intermediate-ca.key -out certs/ca/intermediate-ca.csr -subj "/CN=POC Intermediate CA"
```

### 2.2 Criar as regras

Gera `intermediate-ca.ext`. Não mostra nada na tela.

```bash
printf "basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" > certs/ca/intermediate-ca.ext
```

### 2.3 Assinar com a raiz

Gera `intermediate-ca.crt`.

```bash
openssl x509 -req -in certs/ca/intermediate-ca.csr -CA certs/ca/root-ca.crt -CAkey certs/ca/root-ca.key -CAcreateserial -days 1825 -sha256 -extfile certs/ca/intermediate-ca.ext -out certs/ca/intermediate-ca.crt
```

### 2.4 Conferir

```bash
openssl verify -CAfile certs/ca/root-ca.crt certs/ca/intermediate-ca.crt
```

Esperado: `certs/ca/intermediate-ca.crt: OK`

## 3. Certificado do Nginx

### 3.1 Criar a chave e o pedido (CSR)

Gera `nginx.key` e `nginx.csr`.

```bash
openssl req -newkey rsa:2048 -nodes -sha256 -keyout certs/nginx/nginx.key -out certs/nginx/nginx.csr -subj "/CN=api.poc.test"
```

### 3.2 Criar as regras

Gera `nginx.ext`. Não mostra nada na tela.

```bash
printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:api.poc.test,DNS:localhost\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" > certs/nginx/nginx.ext
```

### 3.3 Assinar com a intermediária

Gera `nginx.crt`.

```bash
openssl x509 -req -in certs/nginx/nginx.csr -CA certs/ca/intermediate-ca.crt -CAkey certs/ca/intermediate-ca.key -CAcreateserial -days 90 -sha256 -extfile certs/nginx/nginx.ext -out certs/nginx/nginx.crt
```

### 3.4 Montar a cadeia

Gera `nginx-fullchain.crt`: primeiro o certificado do Nginx, depois a intermediária.

```bash
cat certs/nginx/nginx.crt certs/ca/intermediate-ca.crt > certs/nginx/nginx-fullchain.crt
```

### 3.5 Conferir

```bash
openssl verify -CAfile certs/ca/root-ca.crt -untrusted certs/ca/intermediate-ca.crt certs/nginx/nginx.crt
```

Esperado: `certs/nginx/nginx.crt: OK`

## 4. Certificado do BFF

### 4.1 Criar a chave e o pedido (CSR)

Gera `bff.key` e `bff.csr`.

```bash
openssl req -newkey rsa:2048 -nodes -sha256 -keyout certs/bff/bff.key -out certs/bff/bff.csr -subj "/CN=bff.poc.test"
```

### 4.2 Criar as regras

Gera `bff.ext`. Não mostra nada na tela.

```bash
printf "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=clientAuth\nsubjectAltName=DNS:bff.poc.test\nsubjectKeyIdentifier=hash\nauthorityKeyIdentifier=keyid\n" > certs/bff/bff.ext
```

### 4.3 Assinar com a intermediária

Gera `bff.crt`.

```bash
openssl x509 -req -in certs/bff/bff.csr -CA certs/ca/intermediate-ca.crt -CAkey certs/ca/intermediate-ca.key -CAcreateserial -days 90 -sha256 -extfile certs/bff/bff.ext -out certs/bff/bff.crt
```

### 4.4 Montar a cadeia

Gera `bff-fullchain.crt`.

```bash
cat certs/bff/bff.crt certs/ca/intermediate-ca.crt > certs/bff/bff-fullchain.crt
```

### 4.5 Conferir

```bash
openssl verify -purpose sslclient -CAfile certs/ca/root-ca.crt -untrusted certs/ca/intermediate-ca.crt certs/bff/bff.crt
```

Esperado: `certs/bff/bff.crt: OK`

E o teste contrário, que **deve falhar**, porque este certificado não serve para servidor:

```bash
openssl verify -purpose sslserver -CAfile certs/ca/root-ca.crt -untrusted certs/ca/intermediate-ca.crt certs/bff/bff.crt
```

Esperado: erro com `unsupported certificate purpose` ou `unsuitable certificate purpose`

## 5. Certificado do Partner (cliente sem permissão)

Cliente válido, emitido pela mesma CA, mas fora da lista da API. Serve para testar a autorização.

```bash
openssl req -newkey rsa:2048 -nodes -sha256 -keyout certs/partner/partner.key -out certs/partner/partner.csr -subj "/CN=partner.poc.test"
```

```bash
sed 's/bff.poc.test/partner.poc.test/' certs/bff/bff.ext > certs/partner/partner.ext
```

```bash
openssl x509 -req -in certs/partner/partner.csr -CA certs/ca/intermediate-ca.crt -CAkey certs/ca/intermediate-ca.key -CAcreateserial -days 90 -sha256 -extfile certs/partner/partner.ext -out certs/partner/partner.crt
```

```bash
cat certs/partner/partner.crt certs/ca/intermediate-ca.crt > certs/partner/partner-fullchain.crt
```

## 6. CAs em que o Nginx confia

Gera `client-ca-chain.crt`. Crie **antes** de subir os containers.

```bash
cat certs/ca/intermediate-ca.crt certs/ca/root-ca.crt > certs/nginx/client-ca-chain.crt
```

## 7. Arquivos da infraestrutura

Cada serviço tem a própria pasta. Os certificados ficam em `certs`.

### 7.1 `docker-compose.yml`

O BFF (3001) e o Nginx (8443) abrem porta no computador. A API fica em uma rede interna.

```yaml
services:
  nginx:
    image: nginx:stable-alpine
    ports:
      - "127.0.0.1:8443:8443"
    volumes:
      - ./nginx/nginx.conf:/etc/nginx/conf.d/default.conf:ro
      - ./certs/nginx/nginx-fullchain.crt:/etc/nginx/certs/nginx-fullchain.crt:ro
      - ./certs/nginx/nginx.key:/etc/nginx/certs/nginx.key:ro
      - ./certs/nginx/client-ca-chain.crt:/etc/nginx/certs/client-ca-chain.crt:ro
    networks:
      public:
        aliases: [api.poc.test]   # name in the certificate, used by the BFF
      internal:
    depends_on: [api]

  bff:
    image: node:22-alpine
    command: ["node", "/app/bff.js"]
    init: true
    ports:
      - "127.0.0.1:3001:3001"
    volumes:
      - ./bff:/app:ro
      - ./certs/ca/root-ca.crt:/certs/root-ca.crt:ro
      - ./certs/bff/bff-fullchain.crt:/certs/bff-fullchain.crt:ro
      - ./certs/bff/bff.key:/certs/bff.key:ro
    networks: [public]   # cannot reach the API directly, only through nginx
    depends_on: [nginx]

  api:
    image: node:22-alpine
    command: ["node", "/app/api.js"]
    init: true
    volumes:
      - ./api:/app:ro
    networks: [internal]   # no published port: only nginx can reach it

networks:
  public:
  internal:
    internal: true
```

### 7.2 `nginx/nginx.conf`

```nginx
server {
    listen 8443 ssl;
    server_name api.poc.test localhost;

    # Server identity (regular TLS)
    ssl_certificate     /etc/nginx/certs/nginx-fullchain.crt;
    ssl_certificate_key /etc/nginx/certs/nginx.key;
    ssl_protocols       TLSv1.2 TLSv1.3;

    # Client identity (mTLS)
    ssl_client_certificate /etc/nginx/certs/client-ca-chain.crt;  # CAs we trust
    ssl_verify_client      on;                                    # certificate required
    ssl_verify_depth       2;                                     # client -> intermediate -> root

    location / {
        proxy_pass http://api:3000;

        # Identity taken from the validated certificate.
        # Always overwrites any X-Client-DN sent by the caller.
        proxy_set_header X-Client-DN $ssl_client_s_dn;
    }
}
```

- `ssl_verify_client on`: exige o certificado do cliente. É a linha que transforma TLS em mTLS.
- `X-Client-DN`: leva à API o nome que está no certificado validado e substitui qualquer valor enviado pelo cliente.

### 7.3 `api/api.js`

```javascript
const http = require("node:http");

// Authorization: a valid certificate is not enough, the client must be listed here.
const ALLOWED_CLIENTS = new Set(["CN=bff.poc.test"]);

function send(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body) + "\n");
}

http
  .createServer((req, res) => {
    const client = req.headers["x-client-dn"]; // set by nginx

    if (!ALLOWED_CLIENTS.has(client)) {
      console.log("DENIED ", client);
      return send(res, 403, { error: "Client not allowed", client });
    }

    console.log("ALLOWED", client);
    send(res, 200, { message: "Hello from the API", client });
  })
  .listen(3000, () => console.log("API listening on port 3000"));
```

### 7.4 `bff/bff.js`

O arquivo está na pasta. O ponto central é o `mtlsAgent`, que faz no Node o que as opções do `curl` faziam:

| `curl` | `https.Agent` | Para que serve |
|---|---|---|
| `--cacert root-ca.crt` | `ca` | Em quem o BFF confia |
| `--cert bff-fullchain.crt` | `cert` | Quem o BFF é |
| `--key bff.key` | `key` | Prova de que é ele |

O login é fictício: não tem senha e a sessão fica em memória.

### 7.5 `bff/public/index.html`

Tela com três botões. Não sabe que o mTLS existe e não tem acesso ao certificado.

## 8. Subir

```bash
docker compose up -d --force-recreate
```

```bash
docker compose ps -a
```

Esperado: `nginx`, `api` e `bff` com status `Up`.

## 9. Testar

### 9.1 BFF: permitido

```bash
curl --cacert certs/ca/root-ca.crt --cert certs/bff/bff-fullchain.crt --key certs/bff/bff.key https://localhost:8443
```

Esperado: `Hello from the API`

### 9.2 Sem certificado: barrado pelo Nginx

```bash
curl --cacert certs/ca/root-ca.crt https://localhost:8443
```

Esperado: `400 No required SSL certificate was sent`

### 9.3 Certificado de servidor usado como cliente: barrado pelo Nginx

```bash
curl --cacert certs/ca/root-ca.crt --cert certs/nginx/nginx-fullchain.crt --key certs/nginx/nginx.key https://localhost:8443
```

Esperado: `400 The SSL certificate error`

### 9.4 Partner: barrado pela API

```bash
curl --cacert certs/ca/root-ca.crt --cert certs/partner/partner-fullchain.crt --key certs/partner/partner.key https://localhost:8443
```

Esperado: `Client not allowed`

### 9.5 Partner fingindo ser o BFF: barrado pela API

```bash
curl --cacert certs/ca/root-ca.crt --cert certs/partner/partner-fullchain.crt --key certs/partner/partner.key -H "X-Client-DN: CN=bff.poc.test" https://localhost:8443
```

Esperado: `Client not allowed`, com `CN=partner.poc.test` na resposta. O Nginx descartou o header falso.

### 9.6 Fluxo completo pelo navegador

Abra <http://localhost:3001> e clique, nesta ordem:

1. **Call API**: `401`. O BFF barra o usuário sem login e nem chama a API.
2. **Log in**: `200`.
3. **Call API**: `200`, com `CN=bff.poc.test` na resposta. A API vê o sistema, não o usuário.

## Problemas comuns

| Sintoma | Causa provável | Solução |
|---|---|---|
| `error loading the config file '...ext'` | O arquivo `.ext` não foi criado | Rodar o `printf` daquela parte e assinar de novo |
| `Couldn't connect to server` na porta 8443 | O Nginx não está no ar | `docker compose ps -a` e `docker compose logs nginx` |
| `cannot load certificate ... No such file` no log | Falta a linha do arquivo no `docker-compose.yml` | Conferir com a parte 7.1 e recriar os containers |
| `unable to get local issuer certificate` | Faltou `--cacert root-ca.crt` ou a intermediária na cadeia | Usar os arquivos `-fullchain.crt` |

## Tipos de arquivo

| Extensão | O que é | Secreto? |
|---|---|---|
| `.key` | Chave privada | **Sim.** Não envie nem suba para o Git |
| `.crt` | Certificado | Não |
| `.csr` | Pedido de assinatura | Não |
| `.ext` | Regras do certificado | Não |
| `.srl` | Controle de número de série | Não |

## Próximos passos

- [x] Certificados
- [x] Nginx e API com TLS comum
- [x] Exigir o certificado do cliente (mTLS)
- [x] Repassar a identidade e aplicar as permissões
- [x] BFF e frontend
- [ ] HTTPS entre o navegador e o BFF
- [ ] Certificado vencido, de outra CA e revogado
- [ ] Troca de certificado sem queda
