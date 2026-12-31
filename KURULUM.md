# Yeni bir Mac'e kurulum

GitHub hesabı ya da giriş gerekmez: kod herkese açık `srtn1986/after-effects-mcp-kurulum` deposundan indirilir.

## 1. Gerekenler

- After Effects (Beta ya da normal sürüm) kurulu olmalı.
- Node.js (LTS): https://nodejs.org — kurduktan sonra Terminal'de `node -v` ile kontrol et.
- git: macOS'ta Terminal'de ilk kez `git` yazınca "Command Line Developer Tools" kurulumunu
  önerir; kabul et. (`git --version` çalışıyorsa zaten var.)

## 2. Kodu indir

```bash
git clone https://github.com/srtn1986/after-effects-mcp-kurulum.git ~/after-effects-mcp
```
```bash
cd ~/after-effects-mcp && npm install
```

`npm install` paketleri internetten indirir ve projeyi derler (`build/` klasörü oluşur).
Yeni npm sürümleri `esbuild ... install scripts not yet covered by allowScripts` uyarısı
verebilir; zararsızdır, derleme yine de yapılır (`build/index.js` oluştuysa tamam).

## 3. Köprüyü After Effects'e kur

```bash
cd ~/after-effects-mcp && npm run install-bridge
```

Şifre ister. After Effects klasörünü kendisi bulur; birden çok sürüm varsa ya da bulamazsa
`AE_PATH="/Applications/Adobe After Effects (Beta)" npm run install-bridge` gibi verilebilir.

## 4. After Effects ayarları

- Settings > Scripting & Expressions > **Allow Scripts to Write Files and Access Network** açık olmalı.
- Window > **mcp-bridge-auto.jsx** ile paneli aç, **Auto-run commands** işaretli olsun.
  Panel açık kaldığı sürece Claude'dan gelen komutları çalıştırır.

## 5. Claude'a tanıt

`~/Library/Application Support/Claude/claude_desktop_config.json` dosyasındaki `mcpServers`
bölümüne ekle (`KULLANICI_ADI` yerine o Mac'teki kullanıcı adı; node yolu `which node` ile):

```json
"AfterEffectsMCP": {
  "command": "/usr/local/bin/node",
  "args": ["/Users/KULLANICI_ADI/after-effects-mcp/build/index.js"]
}
```

Dosya yoksa ya da boşsa içeriği şöyle olur:

```json
{
  "mcpServers": {
    "AfterEffectsMCP": {
      "command": "/usr/local/bin/node",
      "args": ["/Users/KULLANICI_ADI/after-effects-mcp/build/index.js"]
    }
  }
}
```

Sonra Claude uygulamasını yeniden başlat. Araçlar `AfterEffectsMCP` adıyla görünür.

## 6. Güncellemek

```bash
cd ~/after-effects-mcp && git pull && npm run build
```

Daha önce paket dosyasıyla (`after-effects-mcp.bundle`) kurulan bir Mac önce bir kez açık depoya bağlanır
(o Mac'te kodda yapılmış değişiklik varsa silinir):

```bash
cd ~/after-effects-mcp && git remote set-url origin https://github.com/srtn1986/after-effects-mcp-kurulum.git && git fetch origin && git checkout -f -B main origin/main && npm run build
```

Köprü (`src/scripts/mcp-bridge-auto.jsx`) değiştiyse ayrıca `npm run install-bridge` ve
After Effects'te paneli kapatıp yeniden aç; `src/index.ts` değiştiyse Claude'u yeniden başlat.

Not: Yeni Mac'te de değişiklik yapılırsa iki taraf ayrışır. Asıl geliştirme tek Mac'te
(ana Mac) yapılırsa güncelleme her zaman sorunsuz olur.
