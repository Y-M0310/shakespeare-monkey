# 無限の猿とシェイクスピア

毎秒60文字のランダム文字列を生成し、シェイクスピア全集に含まれる断片が偶然生まれたらハイライトするWebアプリです。

## 仕組み

- 1秒ごとに60文字（英字＋空白、または英字のみ）を生成します。
- Project Gutenberg の *The Complete Works of William Shakespeare* をブラウザで読み込みます。
- 原文を英字と空白だけに正規化し、指定した長さ（初期値5文字）の断片を索引化します。
- 生成文字列の中に索引と一致する断片があれば、前後へ可能な範囲で伸ばしてハイライトします。
- 全集を取得できない場合は、有名な一節の抜粋で照合します。

## ローカルで動かす

ビルドは不要です。任意の静的ファイルサーバーでこのフォルダを配信してください。

```bash
python3 -m http.server 8000
```

その後、`http://localhost:8000` を開きます。

## デプロイ

静的サイトとして Vercel にデプロイできます。ビルドコマンドと出力ディレクトリの設定は不要です。

## 原文について

原文は Project Gutenberg eBook #100、*The Complete Works of William Shakespeare* を使用しています。

- https://www.gutenberg.org/ebooks/100
