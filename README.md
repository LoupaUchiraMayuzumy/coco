# GTA Online Mobile

Jogo 3D de mundo aberto (Three.js) + multiplayer (WebSocket) + progresso no MongoDB.

## Estrutura

```
server.js          servidor HTTP + API + WebSocket
build.js           junta src/*.js em public/game.js
src/               o jogo, dividido em 22 partes (01-core … 22-main-loop-pwa)
public/            TUDO que o navegador pode acessar
  index.html  game.js (gerado)  sw.js  manifest.json  css/styles.css
  assets/          ← coloque aqui a sua pasta assets (modelos, sons, ícones)
tests/             testes do servidor (npm test)
```

## Como publicar

1. Copie a sua pasta `assets/` para dentro de `public/assets/` (mescle com `icons/`, que já tem os ícones do app).
   Se preferir deixar `assets/` ao lado do `server.js`, também funciona.
2. `npm install`
3. Variáveis de ambiente:

| Variável | Para quê |
|---|---|
| `MONGODB_URI` (ou `vc1` / `vcl`) | conexão do MongoDB |
| `SESSION_SECRET` | **obrigatória em produção**: texto longo e aleatório que assina os tokens. Sem ela, todo mundo cai quando o servidor reinicia |
| `CSP_MODE` | `report-only` (padrão: só avisa no console do navegador), `enforce` (bloqueia) ou `off`. Veja "Content-Security-Policy" abaixo |
| `ALLOWED_ORIGINS` | só se a API/WebSocket ficar em outro domínio |
| `MONEY_BURST`, `MONEY_PER_SEC`, `XP_BURST`, `XP_PER_SEC` | limites de ganho (padrão: $5000 de uma vez + $8/s; 600 XP + 1,5/s) |
| `MAX_PLAYERS`, `MAX_WS_PER_IP`, `TRUST_PROXY=0` | lotação e proxy |
| `SYNCPAY_CLIENT_ID` | **chave pública** da SyncPay (doações) |
| `SYNCPAY_CLIENT_SECRET` | **chave privada** da SyncPay. Só no servidor, nunca no código nem no git |
| `SYNCPAY_WEBHOOK_TOKEN` | token do webhook da SyncPay (confirma os pagamentos; veja "Doações" abaixo) |
| `SYNCPAY_BASE_URL`, `DONATE_MIN`, `DONATE_MAX` | opcionais: URL da API (padrão `https://api.syncpayments.com.br`) e limites em R$ (padrão 1 e 500) |

4. `npm start`

## Admin (ADM)

O admin é decidido **só pelo banco**: a conta precisa ter `isAdmin: true`. Não existe mais admin por nome de login, por ID
nem por variável de ambiente (`ADMIN_USERS` / `ADMIN_PLAYER_IDS` foram removidas; o servidor avisa no log se elas ainda existirem).
O cliente do jogo nunca consegue gravar esse campo.

Para marcar uma conta como ADM (rode no seu computador, com a conta já cadastrada pelo jogo):

```
MONGODB_URI="mongodb+srv://..." node tools/set-admin.js <login>            # vira ADM e a senha dele vira hash (scrypt)
MONGODB_URI="mongodb+srv://..." node tools/set-admin.js <login> --remove   # deixa de ser ADM
```

- O login é o nome **exato** da conta (maiúsculas contam).
- **Só a senha do ADM é guardada como hash.** A dos jogadores comuns continua em texto puro (decisão do projeto).
  Se um ADM antigo ainda estiver com a senha em texto puro, ela também é convertida no primeiro login dele.
- Tirar o `isAdmin` no Atlas vale na hora (o token não carrega a flag).
- Ao atualizar para esta versão, **marque o seu ADM com o comando acima** — o ID `0000000001` deixou de ser admin automático.

## Content-Security-Policy

O `index.html` sai com uma CSP (os `<script>` inline entram pelo hash, o resto só do próprio servidor e do jsdelivr).
Ela começa em modo **`report-only`**: não bloqueia nada, só mostra no console do navegador (F12) o que bloquearia.
Jogue um pouco, confira se o console não mostra avisos de "Content Security Policy" e então use `CSP_MODE=enforce`.

## Moeda VIX (dinheiro real)

No **inventário**, ao lado do dinheiro do jogo, aparece o saldo em **VIX** (ícone `public/assets/icons/vix.png`). Todo jogador começa com **0**.
Clicar no VIX (ou no app VIX do celular) abre a janela de **Depositar / Sacar** (Pix, pela SyncPay), com a legenda embaixo: **1 VIX = R$ 1,00** e **taxa de R$ 1,00** em cada depósito e em cada saque.

| | Quanto o jogador paga/saca | Taxa | Quanto recebe |
|---|---|---|---|
| Depósito | R$ 10,00 | R$ 1,00 | 9 VIX |
| Saque | 10 VIX | R$ 1,00 | R$ 9,00 (Pix) |

- **O saldo é só do servidor** (campo `vix` na conta). O save do cliente não envia nem aceita esse campo; `tests/vix.js` confere.
- **Depósito:** `POST /vix/deposit` gera o Pix; o VIX só entra quando a SyncPay confirma (o mesmo webhook `/donate/webhook` das doações, ou a consulta de contingência), **uma única vez**.
- **Saque:** `POST /vix/withdraw` debita o saldo de forma atômica (nunca negativo). Por padrão o pedido fica **pendente** para você pagar:
  `node tools/vix-withdrawals.js` lista (chave Pix, CPF do titular e quanto enviar), `--paid <id>` marca como pago e `--refuse <id>` devolve o VIX.
  Com `VIX_AUTO_PAYOUT=1` o servidor envia o Pix sozinho pela SyncPay e, se ela recusar, devolve o VIX na hora.
  ⚠ A documentação pública da SyncPay (syncpay.apidog.io) só mostra os *webhooks* de cash-out, não o endpoint para pedir um saque. O endereço e os campos em `SYNCPAY_PATHS.cashOut` / `syncpayCashOut` (`server.js`) são **suposição**: peça o endpoint de saque à SyncPay e confira antes de ligar o modo automático. Até lá, use o modo manual.
- **Credencial de saque:** a SyncPay recusa o cash-out com `403 — Esta rota só aceita o token da credencial de saque` se for usado o token da credencial de recebimento. Gere a credencial de saque no painel da SyncPay e defina `SYNCPAY_CASHOUT_CLIENT_ID` e `SYNCPAY_CASHOUT_CLIENT_SECRET` (sem elas, o servidor tenta a credencial de recebimento e avisa no log).
- Movimentações ficam na coleção `vixTx` do MongoDB (guarda a chave Pix e o CPF dos saques: proteja o acesso ao banco).
- Ajustes por variável de ambiente: `VIX_FEE` (padrão 1), `VIX_MIN_DEPOSIT` / `VIX_MAX_DEPOSIT` (2 / 500), `VIX_MIN_WITHDRAW` / `VIX_MAX_WITHDRAW` (2 / 500), `VIX_AUTO_PAYOUT` (0).
- Precisa de `SYNCPAY_CLIENT_ID`, `SYNCPAY_CLIENT_SECRET` e `SYNCPAY_WEBHOOK_TOKEN` (os mesmos das doações) para o depósito funcionar.
- Cliente: `src/14-vix.js` (janela) e `updateInvMoney()` em `src/13-economy-jobs.js` (linha do inventário). Hoje o VIX ainda não compra nada no jogo, mas pode ser transferido entre jogadores pelo celular.

## Rastreio do VIX (só o dono)

Cada VIX tem um código fixo e um histórico: depósito em que nasceu, cada envio (de quem para quem, quando) e saque.
Não há rota nem tela: roda só no seu computador, com o endereço do banco, e apenas lê.

```
MONGODB_URI="..." node tools/vix-rastreio.js                      # resumo, saldos e alertas
MONGODB_URI="..." node tools/vix-rastreio.js --jogador <id>       # os VIX de um jogador
MONGODB_URI="..." node tools/vix-rastreio.js --vix <código>       # caminho de um VIX
MONGODB_URI="..." node tools/vix-rastreio.js --csv vix.csv        # planilha com tudo
```

Quem envia ou saca usa primeiro o VIX mais antigo da conta. Não apague registros de `vixTx` nem de `transfers`.

## Assets do CDN

`ASSET_CDN_BASE` (em `src/01-core.js`) aponta para um repositório no GitHub via jsdelivr com uma **tag** (`@v1`), e o dono do repositório
pode mover a tag. Troque `@v1` pelo **hash completo do commit** (40 caracteres) e rode `node build.js`; o servidor avisa no log enquanto for tag.

## Personagem sem esqueleto

Modelo de personagem (`.fbx`) pode vir **só com a malha**. Ao carregar, o jogo copia o esqueleto do `player.fbx` e calcula os pesos
sozinho (`src/07-autorig.js`). Vale para skins, NPCs, polícia, gangue, Dilo, ADM e vendedor. Modelo que já tem esqueleto não muda.

O modelo precisa ser humanoide, em pé e na **mesma pose** do `player.fbx` (braços no mesmo ângulo), sem objetos soltos junto
(chão, arma na mão). Braço colado no corpo deforma mal. No console (F12) procure por `[AutoRig]`; o aviso ⚠ indica pose diferente.
O `player.fbx` precisa continuar com esqueleto.

## Aluguel de scooters

A frota do estacionamento do hospital agora é de scooters (Urban Cub 110), feitas no código em `src/20-scooter.js`
(não precisam de GLB). Ajustes rápidos: `SCOOTERS_PER_SLOT` (quantidade por vaga) em `src/21-vehicles.js`;
velocidade, giro, vida e cores no topo de `src/20-scooter.js`; preço/tempo em `RENT_PRICE`/`RENT_DURATION_MS`.

## Grau (empinar a scooter)

Na scooter, **puxe o analógico pra trás** (ou segure **Espaço** no teclado) andando pra frente: ela empina em volta do eixo da
roda de trás, o personagem acompanha e os outros jogadores veem (`seat: 2` no estado). Precisa de velocidade (`SCOOTER_WHEELIE_MIN_SPEED`);
abaixo de `SCOOTER_WHEELIE_KEEP_SPEED` ou ao bater, ela cai. Ajustes no topo de `src/20-scooter.js`
(`SCOOTER_WHEELIE_ANGLE`, `SCOOTER_WHEELIE_JOY`, …).

## Prefeitura

A entrada é aberta de verdade (vão de 6 m, sem folhas de porta): o saguão fica logo atrás e dá pra ver de fora. O player entra e sai
andando; "dentro" é decidido pela posição (guarda a arma, limita câmera e sala). Carros não sobem a escada (`PREF_BUILDING.vehBlock`).
Depois da missão 1 do Dilo, o objetivo é pegar o emprego de minerador no balcão da prefeitura (`missionsDone.minerIntro`). A missão 1 é: scooter no hospital, loja de armas (AK), destruir o carro dos Verdes, fugir e voltar ao Dilo.

## Entrar e sair de veículos (animações)

Usa duas animações do Mixamo em `public/assets/animações/`: `Entering Car.fbx` e `Exiting Car.fbx`.

- **Carro:** ao entrar, o personagem anda até o banco tocando *Entering Car*; enquanto dirige fica no **último frame**
  dessa animação; ao sair toca *Exiting Car* (o carro vai freando e os controles ficam travados durante a animação).
- **Scooter:** o personagem aparece direto montado (último frame de *Entering Car*); ao sair, sai normal.
- Se os arquivos não existirem, volta ao comportamento antigo (personagem some dentro do veículo).
- Posição sentada: `CAR_SEAT`, `CAR_DOOR_X`, `SCOOTER_SEAT` e giro `SCOOTER_SEAT_YAW` no começo da seção "ENTRAR / SAIR COM ANIMAÇÃO" de `src/21-vehicles.js`
  (em metros; +X direita, +Y cima, −Z frente).
- Tamanho das scooters: `SCOOTER_SCALE` no topo de `src/20-scooter.js` (1 = original, 1.3 = atual).

## Drogas, beber e falas (animações)

Animações do Mixamo em `public/assets/animações/` (se faltar algum arquivo, o jogo cai no comportamento antigo):

- **Drogado** (maconha, cocaína ou MDMA ativos): `Drug Idle.fbx`, `Drung Walk.fbx` e `Drung Run Forward.fbx` substituem parado / andar / correr.
  Também aceita os nomes `Drug …` e `Drunk …`. `DRUG_ANIMS_WITH_WEAPON` (em `src/14-drugs.js`) decide se valem com arma na mão.
- **Beber:** ao usar a droga toca `Drinking.fbx` a 3× (`DRINK_ANIM_SPEED`, player parado) e só no fim dela o item é consumido e os efeitos começam. No carro, sem o arquivo ou congelado, o efeito começa direto.
- **Dano:** todas as drogas tiram **5** de vida a cada 5 s (`DRUG_TICK_DAMAGE`); nunca matam (param em 1).
- **Falas:** cada fala do player (linha dele no diálogo de missão ou mensagem de chat) sorteia `Talking 1.fbx`, `Talking 2.fbx` ou `Talking 3.fbx`
  (`src/14-talk-anim.js`). Ao terminar, volta à animação da ação atual. Não toca se o player estiver andando, no ar, no carro, bebendo, atirando etc.
  Os outros jogadores veem todas essas animações.

## Loja de roupas (skins)

Prédio **URBAN STYLE** no parque do quarteirão (1,1), canto sudeste — longe do banco (canto SO), da prefeitura (quarteirão 1,2), do hospital e da favela.
Porta olha pro caminho do parque; marcador 👕 no minimapa.

- **Terreno:** `CLOTH_LOT` + `prepareClothingLot()` em `src/02-world.js` (praça de pedra, caminho até o parque, árvores do lote removidas em `src/03-bank-shops.js`).
- **Prédio, mecânica e menu:** `src/22-clothing-store.js` (porta de vidro automática, teto que some quando você entra, colisões, manequins).
- **Comprar/equipar:** chegue no palco roxo perto do balcão → botão **👕 Loja de Roupas**. Menu: à esquerda uma **imagem** de cada skin (renderizada ao vivo do FBX, já com a cor de pele escolhida; sem nome), à direita prévia grande, botão Comprar/Equipar e **cores de pele** (grátis).
- **Interface limpa:** `body.ui-clean` esconde tudo que está direto no `<body>` (menos canvas, carregamento, login, diálogo de missão e a loja) no carregamento, login, diálogos de missão e menu da loja (`uiCleanTick` em `22-clothing-store.js`).
- **Salvo na conta:** campo `skins: { owned, equipped, tone }` (cliente → `collectPlayerStateRaw`, servidor valida em `cleanSkins`). O servidor nunca remove skin e só aceita skin nova se o jogador tinha dinheiro pra ela; ainda não confirma o pagamento de fato (mesma limitação dos itens).
- Só a skin comprada (ou admin) é aplicada ao logar. A skin é checada antes de cobrar: se o `.fbx` não existir em `assets/personagem/skins/`, não cobra.
- **Outros jogadores veem a skin:** o servidor guarda a skin e a cor de pele de cada conta e manda junto com o estado (`skin`, `tone`) e numa mensagem `skin` quando alguém compra/troca. No cliente, `setRemoteSkin()` (`src/16-remote-players.js`) troca o modelo do avatar remoto e dá a ele texturas de pele próprias (a cor dele não altera a sua).
- **Skins = arquivos da pasta:** o servidor lista os `.fbx` de `public/assets/personagem/skins/` (`/api/skins`); subpastas (ex.: `cabelo`) são ignoradas. `skin (3).fbx`, `skin 3.fbx` e `skin3.fbx` viram a skin `3`; outros nomes viram um id pelo nome. Pra adicionar uma skin, é só colocar o `.fbx` na pasta. Preço: `SKIN_PRICE_OVERRIDE` / `SKIN_PRICE_DEFAULT` em `server.js`.

## Celular (📱)

O botão 📱 da HUD abre o celular, com os apps **Banco**, **Contatos**, **VIX** e **Configurações** (o ⚙️ saiu do inventário).
O ID do jogador aparece no topo do celular.

- **Banco:** transfere pelo ID, com confirmação mostrando o nome. Dinheiro do jogo sai do **saldo no banco** (deposite antes no Banco Central) e cai no banco de quem recebe. **VIX** vai direto do saldo, sem taxa.
- **Contatos:** quem está online e não está salvo aparece só enquanto estiver no jogo (ou se deixou mensagem não lida). Contato salvo fica na lista e recebe mensagens mesmo offline. Salvar não precisa de aceite.
- **O saldo do banco é só do servidor.** Depósito e saque passam por `POST /phone/bank`; o save do cliente não grava mais `bank`.
- API em `lib/phone.js`, tela em `src/23-phone.js`. Coleções novas no MongoDB: `messages` e `transfers` (livro de todas as transferências; uma que fique `pending` indica queda do servidor no meio do envio: confira os dois saldos).
- Limites: mensagem de até 200 caracteres, 100 contatos, 50 mensagens não lidas por destinatário, 10 transferências por minuto.
- As mensagens não são apagadas automaticamente.
- Testes: `tests/phone.js`.

## Qualidade gráfica (⚙️ Configurações)

Três pré-definidos — **Máximo**, **Médio** e **Mínimo** — ou **⚙️ Personalizado**, onde cada opção é
escolhida separada (o Personalizado é salvo à parte: trocar de pré-definido não apaga o seu).
Na primeira vez ele parte do pré-definido que estava ativo, e há botões "Partir de: Máximo/Médio/Mínimo".

| Grupo | Opção | Valores |
|---|---|---|
| Imagem | Resolução | 75% · 100% · 125% · 150% · 175% (limitada pela tela) |
| | Taxa de quadros | Máxima · Média · Econômica |
| | Suavização de bordas | Nenhuma · FXAA · MSAA ×4 (precisa do pós-processamento) |
| Sombras | Qualidade | Desligadas · Baixa · Média · Alta |
| | Sombras suaves | Sim · Não |
| Efeitos | Pós-processamento | Ligado · Desligado |
| | Bloom | Ligado · Desligado (precisa do pós-processamento) |
| | Detalhe das superfícies | Ligado · Desligado |
| | Nuvens no céu | Ligado · Desligado |
| Mundo | Animação de NPCs à distância | Curta · Média · Longa · Máxima |

Opções que dependem de outra (ex.: Bloom sem pós-processamento) ficam esmaecidas.

- Tudo é definido em `src/01-core.js`: `GFX_PRESETS` (valores de cada pré-definido) e `GFX_OPTION_DEFS`
  (rótulos/valores que o painel desenha). Para criar uma opção nova: adicione a chave em `GFX_PRESETS`,
  uma linha em `GFX_OPTION_DEFS` e use `GFX.opts.<chave>` onde ela deve ter efeito.
- Salvo em `vcl_quality` (`max`/`med`/`low`/`custom`) e `vcl_quality_custom` (JSON; valores inválidos são ignorados).
- Celular começa em **Médio**; desktop em **Máximo**.
- "Mínimo" desliga pós-processamento, detalhe de superfície e nuvens (céu em gradiente simples).

## Visual (céu, iluminação e pós-processamento)

Tudo fica em `src/22-fx-visuals.js`. Em ⚙️ Configurações → **Visual** dá pra trocar o estilo
(🎬 Cinema · 🌇 Pôr do sol · ☁️ Nublado · 🧱 Original) e ajustar ao vivo brilho, saturação,
bloom, vinheta, granulado e detalhe das superfícies (ao arrastar um slider o painel fica quase
transparente pra ver o efeito). Os ajustes ficam salvos no aparelho (`vcl_vfx_v1`).
Estilo = "como parece"; Qualidade = "quanto custa" (os dois são independentes).

- **Céu** procedural (gradiente, sol, nuvens) cuja cor do horizonte é a mesma da névoa.
- **Iluminação**: sol quente + luz ambiente azulada, mais contraste (menos "chapado"); **tone mapping ACES**.
- **Pós-processamento** (`EffectComposer`, carregado sob demanda): bloom, FXAA/MSAA, color grading,
  vinheta, granulado, aberração cromática leve. Liga/desliga conforme as opções de Qualidade.
- **Detalhe de superfície**: `vfxDetail(material)` aplica variação de cor e "sujeira" na base das
  paredes em materiais ESTÁTICOS (ruas, chão, prédios, casas, árvores). Não usar em carros/personagens.
  Desligado = os materiais voltam ao shader normal (sem custo extra).
- **Segurança**: se um shader falhar num aparelho, só aquele efeito é desligado (`renderer.debug.onShaderError`);
  se o pós-processamento der erro, o jogo cai no `renderer.render` normal. Abrir com `?fx=0` volta ao visual
  antigo; `?fx=safe` desliga só o pós-processamento.
- Para criar outro estilo, copie um bloco de `VFX_MOODS` e inclua o nome em `VFX_MOOD_ORDER`.
- `npm test` roda também `tests/fx.js`, `tests/gfx.js` e `tests/ui-quality.js` (lógica com Three.js/DOM falsos).
  **O GLSL só é validado no navegador.**

## Editar o jogo

Edite os arquivos em `src/` e rode `npm run build`. Isso regenera `public/game.js` e sincroniza o
número da versão (`buildNumber` / `buildTag` do `package.json`) no `index.html`, no `sw.js` e dentro do jogo.
`npm run check` confere se tudo está em dia (bom para rodar antes de publicar).

Todas as partes viram um módulo só, então variáveis e funções continuam compartilhadas entre elas como antes.

## O que mudou

**Segurança** (senha dos jogadores em texto puro, de propósito; só a do ADM é hash)
- Login devolve um token assinado; o cliente não manda mais a senha a cada save.
- Admin decidido só pelo banco (`isAdmin`), nunca por nome/ID. `/debug` e as ferramentas de debug só abrem para admin.
- Login único sem diferenciar maiúsculas (`Boss` = `boss`), só alfabeto latino com acentos, nomes reservados (`adm`, `admin`…) por "esqueleto" (`A.d_m-i n` também cai), senha mínima de 6.
- Mensagem `world` do dono do mundo é validada; tiro em NPC/carro só vale de perto; item no chão só pode ser largado/pego perto.
- Saves da mesma conta rodam em fila (sem corrida entre dois saves). `/healthz` não mostra mais o número de jogadores.
- Saves validados: dinheiro, banco e XP só sobem até o "orçamento" por tempo; inventário só aceita itens e campos válidos.
- WebSocket: precisa de token para entrar; nome e flag ADM vêm do servidor; dano, alcance, posição, chat, itens
  no chão e carros são validados; limites de mensagens por segundo; uma conexão por conta.
- Login: 6 erros seguidos bloqueiam por alguns minutos; cadastro limitado por rede; entradas que não são texto são recusadas.
- Arquivos: só `public/` é servido (o `server.js` e o `package.json` não são mais acessíveis); CORS fechado; cabeçalhos de segurança.

**Jogo**
- O saldo do banco agora é salvo no servidor (antes ficava só no `localStorage`; o saldo antigo é migrado uma vez).
- Falha ao salvar: tenta de novo com espera crescente e avisa no chat; salva ao esconder a página.
- Se o servidor cortar um ganho suspeito, o cliente aplica o mesmo corte.

**PWA / desempenho**
- `sw.js`: código sempre atualizado; modelos, sons e o Three.js ficam em cache separado.
- `manifest.json` completo, com ícones (192, 512 e maskable) gerados em `public/assets/icons/`.
- Servidor com gzip (o `game.js` cai de ~830 KB para ~240 KB), ETag/304 e Range.

## Limites conhecidos

- O servidor ainda não sabe se um item foi **comprado**: ele só garante que o inventário é válido.
  Para fechar isso, a loja precisaria comprar pelo servidor.
- O jogo continua confiando no cliente para quase todo o combate (NPCs, carros). As validações acima limitam o estrago, não o eliminam.
- Limites de taxa ficam na memória do processo: com mais de uma instância do servidor, cada uma conta separado (a fila de saves e o rastreio de itens também).
- `TRUST_PROXY` vem ligado: só deixe assim atrás de proxy (Render/Cloudflare). Exposto direto na internet, o `X-Forwarded-For` é forjável e os limites por IP podem ser burlados (use `TRUST_PROXY=0`).
- O três.js vem do jsdelivr sem SRI (não dá para calcular o hash sem rede aqui); o ideal é hospedar uma cópia em `public/vendor/` e apontar o `importmap` para ela.
- Quem estiver com o jogo aberto durante a atualização precisa recarregar a página.

## Câmera do veículo

- **Zoom por velocidade:** indo pra frente a câmera chega mais perto (até `VEH_CAM_FWD_ZOOM` = 28%). Ao olhar pra trás (botão 🔄 / tecla C / ré) o zoom fica travado no valor que estava. Valor negativo afasta em vez de aproximar.
- **Grau:** enquanto a moto empina, a câmera gira devagar pro lado (`VEH_CAM_WHEELIE_YAW`, `VEH_CAM_WHEELIE_RATE_IN` = indo pro lado, `VEH_CAM_WHEELIE_RATE_OUT` = voltando) e volta sozinha ao pousar.
- Constantes em `src/04-collision-player.js`; lógica em `updateCamera` (`src/19-game-loop.js`).

## Proteção contra perda de progresso (login seguro)

- O login só abre depois de **servidor/banco de dados**, **skins** e o mundo estarem carregados (`startBoot` em `src/18-auth-boot.js`).
- Ao entrar, o progresso da conta é lido com até 5 tentativas (`fetchPlayerStateStrict`). Se não der, **o jogador não entra** e vê o aviso — nunca começa com valores padrão.
- O cliente só salva depois de ter lido o progresso (`playerStateLoaded`).
- O servidor recusa salvar (`409`) de quem não leu o progresso antes (`stateServed` em `server.js`) — protege até versões antigas do jogo que ficaram em cache.
- Câmera: `VEH_CAM_FWD_ZOOM` = 0.5.

## Veículos no multiplayer

- O servidor repassa a chave do veículo do jogador (`v:p3`, `s3`, `g`) — `VEH_KEY_RE` em `server.js`. Antes ele só aceitava o formato sem `v:` e descartava a scooter alugada, então os outros jogadores não viam o veículo.
- Veículo largado por outro jogador fica onde foi deixado (`netHoldUntil`), em vez de ser puxado de volta pra posição do dono do mundo.
- Scooter não é destruída por bater em construção (a vida mínima é 15); só tiros/explosões/outros veículos podem destruí-la.
- Heartbeat do WebSocket: 30 s (conexão móvel ruim não derruba mais o jogador tão fácil).

## Combate

- **Socos:** o combo tem só 3 golpes (`PUNCH_NAMES` / `PUNCH_LAST_STEP` em `src/05-state-inventory.js`). O 4º soco foi descartado (animação nem é mais carregada).
- **Tiro no ar:** atirando com pistola ou AK enquanto pula, o personagem mantém a animação de pulo da arma (`pistolJump` / `rifleJump`); o tiro sai normalmente. Ao pousar com o gatilho ainda pressionado, volta a animação de tiro.

## Efeitos sonoros

- Módulo: `src/22-audio-sfx.js`. Lista de arquivos e onde colocar: `public/assets/SONS-LEIA-ME.txt`.
- Todos têm **efeito de distância** (volume cai até sumir, pan esquerda/direita) e são **ouvidos pelos outros jogadores** (mensagem `sfx` repassada pelo servidor a quem está perto: 90 m; sirene 170 m).
- Comida (`comida.mp3`): ao usar energético, salgado ou refrigerante. Recarga (`Reload gun.mp3`): ao recarregar a AK. Rolar e socar (`esforço.mp3`): tom e timbre mudam a cada vez. Soco que acerta (`soco 1/2.mp3`): alterna. Assalto (`grito de assalto.mp3`): atendente grita quando o assalto começa. Sirene (`sirene policia.mp3`): em loop enquanto algum policial avista o suspeito; para ao perder de vista.
- Arquivo ausente = só aquele som fica mudo.
- **Câmera ao rolar armado:** fica normal (como desarmado) durante o rolamento e volta ao padrão armado quando termina.

## Doações (Pix via SyncPay)

No topo de ⚙️ Configurações há o botão **💚 Doar para o jogo · PIX**. O jogador escolhe o valor, informa nome, CPF, e-mail e telefone
(a SyncPay exige os dados do pagador), recebe o código copia e cola e o jogo avisa sozinho quando o pagamento cair.

**Configuração (uma vez):**
1. No painel da SyncPay, **autorize o IP de saída do seu servidor** (a doc diz que IP e chave de API precisam ser autorizados).
2. Defina `SYNCPAY_CLIENT_ID` e `SYNCPAY_CLIENT_SECRET` no servidor.
3. Crie um webhook (evento `cashin`) apontando para `https://SEU-SITE/donate/webhook`. A resposta mostra o `token` **uma única vez**:
   guarde em `SYNCPAY_WEBHOOK_TOKEN`.

**Como funciona:**
- O navegador só fala com `POST /donate/create` e `GET /donate/status/:id` no **seu** servidor. A chave privada nunca sai dele.
- A confirmação vem por `POST /donate/webhook` (exige `Authorization: Bearer <token>`). A API de consulta da SyncPay aceita só
  **5 consultas por transação**, então ela é só contingência (até 3, espaçadas de 5 min), nunca em loop.
- Os dados do pagador vão direto à SyncPay e não são salvos nem logados.
- Limites: 8 Pix por IP a cada 10 min; valor entre `DONATE_MIN` e `DONATE_MAX`. Sem as chaves, o botão avisa "indisponível".
- A conversa com a SyncPay está em `SYNCPAY_PATHS` + `syncpay*()` no `server.js`. Visual: `openDonatePanel` em `src/14-drops-inventory.js`.
