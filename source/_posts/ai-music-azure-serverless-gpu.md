---
title: 用 Azure 打造 AI 作曲網站：輸入想法或自己的歌詞，十幾分鐘後得到一首完整的歌
date: 2026-12-09 20:00:00
tags: [Azure, AI, Music-Generation, Terraform, Serverless, Python, SystemDesign]
categories: [Azure, AI]
keywords: Azure,AI-Music,ACE-Step,Container-Apps-Job,Serverless-GPU,Azure-Functions,Flex-Consumption,Terraform,Azure-OpenAI,GitHub-Pages,idempotency,FLAC
description: "在 Azure 上用 serverless GPU 跑開源音樂模型 ACE-Step，搭配 Azure Functions 與 GitHub Pages，做出可輸入想法或自寫歌詞的 AI 作曲網站，並分享實測數據與踩坑"
lang: zh-tw
---

## 前言

這篇介紹我做的一個小專案：在網頁上輸入一個想法（例如「下雨天，一個人慢慢走回家」），選曲風、情緒、人聲與長度，系統就產生一首**有人聲、有伴奏、有歌詞的完整歌曲**。如果你已經有歌詞，也可以貼上自己的詞，AI 會照你的詞演唱，不會改任何一個字。

試用網站：<https://isdaniel.github.io/ai-music-azure/web/>

想測試或交流？文末有聯絡方式。

這是一首 AI 產生的音樂: https://isdaniel.github.io/ai-music-azure/web/#99b5cc97f2cb913d69ca9c21af5d2a2d

---

## 一、你可以做什麼

| 功能 | 說明 |
|------|------|
| 一句話作曲 | 輸入想法，由 AI 寫詞並作曲 |
| 自己寫詞 | 貼上自己的歌詞，AI 只負責譜曲與演唱 |
| 曲風與情緒 | 流行、搖滾、民謠、抒情、Lo-fi、爵士、電子、嘻哈等；輕柔、振奮、浪漫、壯闊等情緒可複選 |
| 人聲 | 女聲、男聲或純音樂 |
| 語言 | 中文、英文、日文、韓文、西班牙文等 |
| 長度 | 1 到 4 分鐘 |
| 速度 | 可指定 BPM，或交給 AI 決定 |
| 音檔格式 | MP3（有損、檔案小）、FLAC（無損、壓縮）、WAV（無損、未壓縮） |

- **自寫詞不被改字。** 你可以勾選「讓 AI 幫我加上段落標籤」（`[Verse]`、`[Chorus]` 這類標記，幫助模型理解歌曲結構）。AI 只被允許插入標籤行；伺服器會把結果和你的原文逐字比對，只要有任何一個字不同，就丟掉 AI 的版本，用你的原文。
- **歌詞寫作說明。** 網頁上有範本、完整範例（約 4 分鐘、26 行），以及一頁獨立的寫詞指南，說明一行大約對應多久的演唱、怎麼寫比較好唱。
- **歌曲要有結尾。** 太短的歌詞容易讓歌曲在奇怪的地方結束，所以網頁會提醒你補上 `[Outro]` 段。
- **無損輸出。** 需要剪輯或後製時，可以選 FLAC 或 WAV，而不是只有壓縮過的 MP3。

---

## 二、系統架構

```
瀏覽器（GitHub Pages，純靜態網頁）
   │
   ▼
Azure Function（公開的 API：建立歌曲、查狀態、取音檔）
   ├─ Azure OpenAI：把想法整理成歌詞與曲風描述
   └─ 啟動 GPU 工作（Azure Container Apps Job）
            └─ ACE-Step 1.5 音樂生成模型，跑在 serverless T4 GPU 上
   │
   ▼
Azure Storage（私有，歌曲與狀態都存在這裡）
```

幾個設計決定：

1. **GPU 只在需要時才開。** 每首歌是一次獨立的 GPU 工作，做完就釋放。
2. **整個環境用 Terraform 建立。** 一個 `terraform apply` 建好，一個 `terraform destroy` 清掉，不會留下忘記關的資源。
3. **前端不需要伺服器。** 網頁是純靜態檔案，放在 GitHub Pages。
4. **Azure 目前沒有音樂生成模型。** 我查過 Azure 的模型目錄，音訊類模型都是語音（轉文字、文字轉語音）。所以音樂模型是我自己放進容器裡跑的開源模型 ACE-Step。

---

## 三、品質與等待時間

### 音檔格式實測（同一首 60 秒歌，48 kHz、16 位元、立體聲）

| 格式 | 檔案大小 | 4 分鐘估計 |
|------|---------:|-----------:|
| MP3（有損，192 kbps） | 約 1.4 MB | 約 5.5 MB |
| FLAC（無損） | 約 4.9 MB | 約 20 MB |
| WAV（無損） | 約 11.5 MB | 約 46 MB |

4 分鐘的大小是由 60 秒外推的，沒有逐一實測。

## 五、目前的限制

- 目前是**邀請碼制**的測試版，每個邀請碼有每日點數（1 點等於 1 分鐘的音樂），不是公開開放使用。
- 音樂是 AI 產生的，品質有隨機性，請勿用於侵權或誤導用途。自寫歌詞需要勾選聲明：歌詞是你自己寫的，或你有權使用。

## 結論

這個專案想驗證的是：**不用自己養 GPU 主機，也能提供「輸入想法，得到一首歌」的服務**。serverless GPU 讓成本跟使用量成正比，Terraform 讓整個環境可以一鍵重建，GitHub Pages 讓前端零成本。

真正花時間的不是串接模型，而是那些「讓它可靠」的細節：重試不重複扣款、失敗能退點、部署不中斷、估計時間要準、輸出檔案要正確。

如果你正在評估「在 Azure 上跑開源 AI 模型，只在用到時才付 GPU 費用」這種做法，這個專案是一個完整、可重現的範例。

## 想試試看嗎？

- **試用網站：** <https://isdaniel.github.io/ai-music-azure/web/>
- **需要邀請碼才能產生歌曲。** 想測試，或想了解實作細節、討論架構，歡迎聯繫我。
- **聯絡方式：** 在 GitHub 上找 [isdaniel](https://github.com/isdaniel)，開 Issue 或發訊息都可以。
- **Repo Url**: https://isdaniel.github.io/ai-music-azure/