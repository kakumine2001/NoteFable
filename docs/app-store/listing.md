# App Store 商店信息

App Store Connect → App → App 信息 / iOS App 的版本页。iOS 版目前只发 TestFlight；这里是 App Store 产品页要填的文字，提交审核前按这里填。语言与 App 界面相同 17 种：English (U.S.)（主要语言）、Chinese (Simplified)、Chinese (Traditional)、Japanese、Korean、Spanish (Mexico) 和 Spanish (Spain)（同一份）、French、German、Portuguese (Brazil)、Italian、Indonesian、Vietnamese、Thai、Hindi、Arabic、Turkish、Russian。字数上限：名称 30、副标题 30、推广文本 170、关键词 100 字节（按 UTF-8 计；逗号分隔、逗号后不加空格）、描述 4000。

填写不用登录网页：GitHub Actions 的 `iOS App Store listing` 工作流按本文写入（先 dry run 再 apply，见 [ios.md](../architecture/ios.md#app-store-商店信息写入)）。脚本按本文的结构读取：每个语言一节，节里五条按现在的顺序（副标题、推广文本、关键词、iOS 登录说明、iOS 价格说明），网址和类别取自下面的规则；改节标题、条目顺序或规则写法时同时改 `scripts/release/ios-store-listing.py`。改了本文或 Play 的名称、完整说明后运行 `python3 scripts/release/ios-store-listing.py --check`（拼出的描述比 Play 的长，Play 没超限这里也可能超；PR 里也会检查）。

提交审核用的其他信息（年龄分级、审核备注、版权、订阅文字、TestFlight 说明）在 [review-info.md](review-info.md)，同一个工作流写入。

内容只写 iOS 版已经能用的功能（见 [ios-native.md](../architecture/ios-native.md)）。iOS 用 App Store 订阅内购（[billing.md](../architecture/billing.md)）：描述写清 Pro 提高什么、自动续订和取消方式，不写具体价格（各店面不同，以 App 内显示为准）和试用（有介绍优惠时由 App Store 显示），并附使用条款和隐私政策链接（审核指南 3.1.2）；不引导去别处购买（3.1.1）。内购要随 App 版本一起送审。关键词不放别家的品牌名（2.3.7）。

## 各语言共用的规则

- **名称**：与 Play 的应用名相同（[docs/play-store/listing.md](../play-store/listing.md)）。
- **描述**：Play 同一语言的“完整说明”，换两处，其余不变（隐私政策链接保留）：① 同步那一节的第一条（讲不注册试用和登录后同步的那条）换成下面各语言的“iOS 登录说明”（保留行首的“• ”）。iOS 支持 Apple 登录，网页可按配置开放，Android 暂不支持。Apple 账户独立于 Google 和邮箱账户。商店说明仅承诺使用同一 Apple 账户在 iPhone 和 iPad 之间同步，不以网页已开放 Apple 登录为前提；提交审核前要在服务端配好 Apple 登录（[deployment.md](../architecture/deployment.md)）。② 最后一段价格说明（NoteFable Pro 那段）换成各语言的“iOS 价格说明”（已含使用条款链接）。
- **网址**：技术支持 https://notefable.com、营销 https://notefable.com、隐私政策 https://notefable.com/privacy。
- **类别**：主要 教育（Education），次要 效率（Productivity）。
- 截图：iPhone 必须提供 Dynamic Island 中尺寸（如 1206 × 2622），可另附 6.9 英寸（1320 × 2868）；App 支持 iPad，还必须提供 13 英寸 iPad（2064 × 2752）。正式截图由 CI 生成（给 PR 加 `ios-store-screenshots` 标签，见 [ios.md](../architecture/ios.md#app-store-商店截图)）：iPhone 1206 × 2622、iPad 2064 × 2752 的 JPEG，画面故事、标题和顺序与 Google Play 的商店截图相同；确认后提交到 `mobile/ios/app-store/screenshots/iphone/`、`ipad/`（按文件名排序，工作流传到 en-US），当前文件就是要上传的版本；PR 检查平时的模拟器截图（`mobile/ios/scripts/ci-screenshots.sh`）只用于核对界面，不直接上传。

## English (U.S.)

- **Subtitle**: Notes, slides & whiteboards
- **Promotional text**: Type or dictate your question. Auto picks a model for you. Save the answer as a note, turn it into slides or ask AI to draw a diagram on a whiteboard.
- **Keywords**: study,notebook,presentation,deck,diagram,mind map,assistant,learning,pdf,markdown,school,homework
- **iOS 登录说明**: Try it without an account. Sign in with Apple to sync your chats and Workspace across your iPhone and iPad, or with Google or an email code to also sync them with notefable.com.
- **iOS 价格说明**: Free to use, with daily and monthly limits on AI messages and images, and 500 MB of file storage when signed in. NoteFable Pro (monthly auto-renewing subscription) raises the limits to 2,000 messages and 60 images a month (up to 10 images a day) and storage to 10 GB. The price is shown in the app before you subscribe. Payment is charged to your Apple Account, and the subscription renews automatically unless you cancel at least 24 hours before the end of the period; manage or cancel it in your Apple Account settings. No ads. Terms of Use: https://notefable.com/terms

## Chinese (Simplified)

- **副标题**：笔记、幻灯片和白板
- **推广文本**：打字或说出问题，Auto 会帮你选模型。把回答存成笔记、做成幻灯片，或让 AI 在白板上画成图。
- **关键词**：学习,笔记本,演示,思维导图,图表,AI助手,知识整理,复习,作业,PDF,Markdown,学生
- **iOS 登录说明**：不注册也能直接试用。通过 Apple 登录后，对话和工作区在你的 iPhone 和 iPad 之间同步；用 Google 或邮箱验证码登录后，还能和 notefable.com 同步。
- **iOS 价格说明**：免费使用，AI 消息和图片有每天、每月的使用上限，登录后有 500 MB 文件存储空间。订阅 NoteFable Pro（按月自动续订）后，每月可用 2,000 条消息和 60 张图片（每天最多 10 张），存储空间增至 10 GB。订阅前 App 内会显示价格；费用从你的 Apple 账户扣除，除非在当前周期结束前至少 24 小时取消，否则会自动续订，可在 Apple 账户设置中管理或取消。没有广告。使用条款：https://notefable.com/terms

## Chinese (Traditional)

- **副標題**：筆記、投影片和白板
- **推廣文字**：打字或說出問題，Auto 會幫你選模型。把回答存成筆記、做成投影片，或讓 AI 在白板上畫成圖。
- **關鍵字**：學習,筆記本,簡報,心智圖,圖表,AI助理,知識整理,複習,作業,PDF,Markdown,學生
- **iOS 登入說明**：不註冊也能直接試用。使用 Apple 登入後，對話和工作區會在你的 iPhone 和 iPad 之間同步；用 Google 或電子郵件驗證碼登入後，還能與 notefable.com 同步。
- **iOS 價格說明**：免費使用，AI 訊息和圖片有每天、每月的使用上限，登入後有 500 MB 檔案儲存空間。訂閱 NoteFable Pro（按月自動續訂）後，每月可使用 2,000 則訊息和 60 張圖片（每天最多 10 張），儲存空間增至 10 GB。訂閱前 App 內會顯示價格；費用會從你的 Apple 帳號扣款，除非在目前週期結束前至少 24 小時取消，否則會自動續訂，可在 Apple 帳號設定中管理或取消。沒有廣告。使用條款：https://notefable.com/terms

## Japanese

- **サブタイトル**：ノート・スライド・ホワイトボード
- **プロモーションテキスト**：文字や音声で質問すると、Auto がモデルを選んでくれる。答えをノートに残したり、スライドにまとめたり、AI にホワイトボードで図解してもらったりしよう。
- **キーワード**：勉強,学習,プレゼン,マインドマップ,図解,アシスタント,メモ,復習,PDF,学生
- **iOS のログインの説明**：アカウントなしですぐに試せます。Apple でサインインすると、チャットとワークスペースが iPhone と iPad の間で同期されます。Google かメールの確認コードでログインすれば、notefable.com とも同期されます。
- **iOS の料金の説明**：無料で使えます（AI メッセージと画像には 1 日・1 か月の上限があり、ログインするとファイルを 500 MB まで保存できます）。NoteFable Pro（1 か月の自動更新サブスクリプション）では、1 か月にメッセージ 2,000 件・画像 60 枚まで（1 日 10 枚まで）使え、保存容量は 10 GB になります。価格は登録前にアプリ内に表示されます。料金は Apple Account に請求され、期間終了の 24 時間前までに解約しないと自動で更新されます。管理と解約は Apple Account の設定からできます。広告はありません。利用規約：https://notefable.com/terms

## Korean

- **부제**: 노트, 슬라이드, 화이트보드
- **프로모션 텍스트**: 글이나 음성으로 질문하면 Auto가 모델을 골라 줘요. 답변을 노트에 저장하거나 슬라이드로 만들거나 AI에게 화이트보드에 다이어그램을 그려 달라고 하세요.
- **키워드**: 공부,학습,프레젠테이션,마인드맵,다이어그램,AI비서,메모,복습,PDF,학생
- **iOS 로그인 안내**: 계정 없이 바로 써 볼 수 있어요. Apple로 로그인하면 iPhone과 iPad 사이에서 채팅과 워크스페이스가 동기화되고, Google 또는 이메일 인증 코드로 로그인하면 notefable.com과도 동기화됩니다.
- **iOS 요금 안내**: 무료로 쓸 수 있으며 AI 메시지와 이미지에는 일일·월간 한도가 있고, 로그인하면 파일 저장 공간 500 MB를 쓸 수 있어요. NoteFable Pro(월간 자동 갱신 구독)는 한 달 메시지 2,000개, 이미지 60개(하루 최대 10개)까지 늘려 주고 저장 공간은 10 GB가 됩니다. 구독 전에 앱에 가격이 표시됩니다. 요금은 Apple 계정으로 청구되며, 기간이 끝나기 최소 24시간 전에 해지하지 않으면 자동으로 갱신됩니다. Apple 계정 설정에서 관리하거나 해지할 수 있어요. 광고는 없습니다. 이용약관: https://notefable.com/terms

## Spanish (Mexico) / Spanish (Spain)

- **Subtítulo**: Notas, diapositivas y pizarras
- **Texto promocional**: Escribe o dicta tu pregunta. Auto elige el modelo por ti. Guarda la respuesta como nota, conviértela en diapositivas o pide un diagrama en la pizarra.
- **Palabras clave**: estudio,cuaderno,presentación,diagrama,mapa mental,asistente,apuntes,aprender,pdf,markdown,escuela
- **Inicio de sesión en iOS**: Pruébalo sin cuenta. Inicia sesión con Apple para sincronizar tus chats y tu Espacio entre tu iPhone y tu iPad, o con Google o un código por correo para sincronizarlos también con notefable.com.
- **Precio en iOS**: Uso gratuito con límites diarios y mensuales de mensajes e imágenes de IA, y 500 MB de almacenamiento para tus archivos al iniciar sesión. NoteFable Pro (suscripción mensual de renovación automática) sube los límites a 2.000 mensajes y 60 imágenes al mes (hasta 10 imágenes al día) y el almacenamiento a 10 GB. El precio se muestra en la app antes de suscribirte. El pago se carga a tu cuenta de Apple y la suscripción se renueva automáticamente salvo que la canceles al menos 24 horas antes de que termine el periodo; puedes gestionarla o cancelarla en los ajustes de tu cuenta de Apple. Sin anuncios. Condiciones de uso: https://notefable.com/terms

## French

- **Sous-titre**: Notes, diapositives, tableaux
- **Texte promotionnel**: Écrivez ou dictez votre question. Auto choisit le modèle. Gardez la réponse en note, créez des diapositives ou demandez un schéma sur le tableau blanc.
- **Mots-clés**: étude,cahier,présentation,diagramme,carte mentale,assistant,cours,apprendre,pdf,markdown,école
- **Connexion sur iOS**: Essayez sans compte. Connectez-vous avec Apple pour synchroniser vos conversations et votre Espace entre iPhone et iPad, ou avec Google ou un code reçu par e-mail pour les synchroniser aussi avec notefable.com.
- **Prix sur iOS**: Gratuit, avec des limites quotidiennes et mensuelles sur les messages et images IA, et 500 MB de stockage pour vos fichiers une fois connecté. NoteFable Pro (abonnement mensuel à renouvellement automatique) porte les limites à 2 000 messages et 60 images par mois (jusqu'à 10 images par jour) et le stockage à 10 GB. Le prix est affiché dans l'application avant l'abonnement. Le paiement est débité sur votre compte Apple et l'abonnement se renouvelle automatiquement, sauf résiliation au moins 24 heures avant la fin de la période ; gérez-le ou résiliez-le dans les réglages de votre compte Apple. Sans publicité. Conditions d'utilisation : https://notefable.com/terms

## German

- **Untertitel**: Notizen, Folien, Whiteboards
- **Werbetext**: Tippe oder diktiere deine Frage. Im Auto-Modus wählt die App das Modell. Erstelle aus Antworten Notizen, Folien oder Diagramme auf dem Whiteboard.
- **Keywords**: lernen,notizbuch,präsentation,diagramm,mindmap,assistent,schule,studium,pdf,markdown,mitschrift
- **Anmeldung auf iOS**: Ohne Konto ausprobieren. Melde dich mit Apple an, um Chats und Arbeitsbereich zwischen iPhone und iPad zu synchronisieren, oder mit Google oder einem Code per E-Mail, um sie auch mit notefable.com zu synchronisieren.
- **Preis auf iOS**: Kostenlos nutzbar mit täglichen und monatlichen Limits für KI-Nachrichten und -Bilder und 500 MB Speicherplatz für deine Dateien, wenn du angemeldet bist. NoteFable Pro (monatliches Abo mit automatischer Verlängerung) erhöht die Limits auf 2.000 Nachrichten und 60 Bilder im Monat (bis zu 10 Bilder pro Tag) und den Speicherplatz auf 10 GB. Der Preis wird vor dem Abschluss in der App angezeigt. Die Zahlung wird deinem Apple-Account belastet, und das Abo verlängert sich automatisch, wenn du es nicht mindestens 24 Stunden vor Ende des Zeitraums kündigst; verwalten und kündigen kannst du es in den Einstellungen deines Apple-Accounts. Keine Werbung. Nutzungsbedingungen: https://notefable.com/terms

## Portuguese (Brazil)

- **Subtítulo**: Notas, slides, quadros brancos
- **Texto promocional**: Digite ou dite sua pergunta. O modo Auto escolhe o modelo. Salve a resposta como nota, crie slides ou peça à IA um diagrama no quadro branco.
- **Palavras-chave**: estudo,caderno,apresentação,diagrama,mapa mental,assistente,aprender,anotações,pdf,escola
- **Login no iOS**: Experimente sem conta. Entre com a Apple para sincronizar conversas e o seu Espaço entre iPhone e iPad, ou com o Google ou um código por e-mail para sincronizá-los também com o notefable.com.
- **Preço no iOS**: Uso gratuito com limites diários e mensais de mensagens e imagens de IA, e 500 MB de armazenamento para seus arquivos ao entrar na conta. O NoteFable Pro (assinatura mensal com renovação automática) aumenta os limites para 2.000 mensagens e 60 imagens por mês (até 10 imagens por dia) e o armazenamento para 10 GB. O preço aparece no app antes da assinatura. A cobrança é feita na sua Conta Apple, e a assinatura é renovada automaticamente se não for cancelada pelo menos 24 horas antes do fim do período; gerencie ou cancele nos ajustes da sua Conta Apple. Sem anúncios. Termos de uso: https://notefable.com/terms

## Italian

- **Sottotitolo**: Note, presentazioni e lavagne
- **Testo promozionale**: Scrivi o detta la domanda. Auto sceglie il modello per te. Salva la risposta come nota, crea diapositive o chiedi uno schema sulla lavagna.
- **Parole chiave**: studio,quaderno,presentazione,diagramma,mappa mentale,assistente,appunti,imparare,pdf,markdown
- **Accesso su iOS**: Provalo senza account. Accedi con Apple per sincronizzare chat e Spazio tra iPhone e iPad, oppure con Google o con un codice via email per sincronizzarli anche con notefable.com.
- **Prezzo su iOS**: Gratuito con limiti giornalieri e mensili per messaggi e immagini IA, e 500 MB di spazio per i tuoi file quando accedi. NoteFable Pro (abbonamento mensile con rinnovo automatico) porta i limiti a 2.000 messaggi e 60 immagini al mese (fino a 10 immagini al giorno) e lo spazio a 10 GB. Il prezzo è mostrato nell'app prima di abbonarti. L'addebito avviene sul tuo Account Apple e l'abbonamento si rinnova automaticamente se non lo annulli almeno 24 ore prima della fine del periodo; puoi gestirlo o annullarlo nelle impostazioni del tuo Account Apple. Nessuna pubblicità. Condizioni d'uso: https://notefable.com/terms

## Indonesian

- **Subjudul**: Catatan, slide, papan tulis
- **Teks promosi**: Ketik atau ucapkan pertanyaan Anda. Auto memilih modelnya. Simpan jawaban sebagai catatan, buat slide, atau minta AI menggambar diagram di papan tulis.
- **Kata kunci**: belajar,buku catatan,presentasi,diagram,peta pikiran,asisten,sekolah,kuliah,pdf,markdown,tugas
- **Login di iOS**: Coba tanpa akun. Masuk dengan Apple untuk menyinkronkan chat dan Ruang kerja antara iPhone dan iPad, atau dengan Google atau kode email untuk juga menyinkronkannya dengan notefable.com.
- **Harga di iOS**: Gratis digunakan dengan batas harian dan bulanan untuk pesan dan gambar AI, serta penyimpanan file 500 MB setelah masuk. NoteFable Pro (langganan bulanan yang diperpanjang otomatis) menaikkan batas menjadi 2.000 pesan dan 60 gambar per bulan (hingga 10 gambar per hari) dan penyimpanan menjadi 10 GB. Harga ditampilkan di aplikasi sebelum Anda berlangganan. Pembayaran ditagihkan ke Akun Apple Anda, dan langganan diperpanjang otomatis kecuali dibatalkan paling lambat 24 jam sebelum periode berakhir; kelola atau batalkan di pengaturan Akun Apple. Tanpa iklan. Ketentuan Penggunaan: https://notefable.com/terms

## Vietnamese

- **Phụ đề**: Ghi chú, slide và bảng trắng
- **Văn bản quảng bá**: Gõ hoặc nói câu hỏi. Auto sẽ chọn mô hình cho bạn. Lưu câu trả lời thành ghi chú, tạo trang chiếu hoặc nhờ AI vẽ sơ đồ trên bảng trắng.
- **Từ khóa**: học tập,sổ tay,thuyết trình,sơ đồ tư duy,trợ lý,ôn tập,bài tập,pdf,sinh viên
- **Đăng nhập trên iOS**: Dùng thử không cần tài khoản. Đăng nhập bằng Apple để đồng bộ chat và Không gian giữa iPhone và iPad, hoặc bằng Google hay mã qua email để đồng bộ cả với notefable.com.
- **Giá trên iOS**: Miễn phí với giới hạn hằng ngày và hằng tháng cho tin nhắn và hình ảnh AI, cùng 500 MB lưu trữ tệp khi đăng nhập. NoteFable Pro (gói đăng ký tháng tự động gia hạn) nâng giới hạn lên 2.000 tin nhắn và 60 hình ảnh mỗi tháng (tối đa 10 hình ảnh mỗi ngày) và dung lượng lưu trữ lên 10 GB. Giá được hiển thị trong ứng dụng trước khi bạn đăng ký. Phí được tính vào Tài khoản Apple của bạn và gói sẽ tự động gia hạn trừ khi bạn hủy ít nhất 24 giờ trước khi hết kỳ; quản lý hoặc hủy trong phần cài đặt Tài khoản Apple. Không có quảng cáo. Điều khoản sử dụng: https://notefable.com/terms

## Thai

- **คำบรรยายย่อย**: โน้ต สไลด์ และไวท์บอร์ด
- **ข้อความโปรโมท**: พิมพ์หรือพูดคำถาม แล้วให้ Auto เลือกโมเดลให้คุณ บันทึกคำตอบเป็นโน้ต ทำเป็นสไลด์ หรือขอให้ AI วาดแผนภาพบนไวท์บอร์ด
- **คำสำคัญ**: เรียน,การบ้าน,พรีเซนต์,มายด์แมป,pdf,markdown
- **การลงชื่อเข้าใช้บน iOS**: ลองใช้ได้โดยไม่ต้องมีบัญชี ลงชื่อเข้าด้วย Apple เพื่อซิงค์แชทและพื้นที่ทำงานระหว่าง iPhone กับ iPad หรือลงชื่อเข้าใช้ด้วย Google หรือรหัสทางอีเมลเพื่อซิงค์กับ notefable.com ด้วย
- **ราคาบน iOS**: ใช้ฟรีโดยมีขีดจำกัดรายวันและรายเดือนสำหรับข้อความและรูปภาพ AI และมีพื้นที่เก็บไฟล์ 500 MB เมื่อลงชื่อเข้าใช้ NoteFable Pro (สมัครสมาชิกรายเดือนแบบต่ออายุอัตโนมัติ) เพิ่มขีดจำกัดเป็น 2,000 ข้อความและ 60 รูปต่อเดือน (สูงสุด 10 รูปต่อวัน) และพื้นที่เก็บไฟล์เป็น 10 GB แอปจะแสดงราคาก่อนสมัคร ระบบเรียกเก็บเงินจากบัญชี Apple ของคุณ และต่ออายุอัตโนมัติเว้นแต่จะยกเลิกอย่างน้อย 24 ชั่วโมงก่อนสิ้นสุดรอบ จัดการหรือยกเลิกได้ในการตั้งค่าบัญชี Apple ไม่มีโฆษณา ข้อกำหนดการใช้งาน: https://notefable.com/terms

## Hindi

- **उपशीर्षक**: नोट्स, स्लाइड और व्हाइटबोर्ड
- **प्रचार टेक्स्ट**: सवाल टाइप करें या बोलें। Auto आपके लिए मॉडल चुनता है। जवाब को नोट में सहेजें, स्लाइड बनाएँ या AI से व्हाइटबोर्ड पर डायग्राम बनवाएँ।
- **कीवर्ड**: पढ़ाई,होमवर्क,प्रेजेंटेशन,डायग्राम,pdf
- **iOS पर साइन इन**: बिना खाते के आज़माएं। iPhone और iPad के बीच चैट और वर्कस्पेस सिंक करने के लिए Apple से साइन इन करें, या उन्हें notefable.com से भी सिंक करने के लिए Google या ईमेल कोड से साइन इन करें।
- **iOS पर कीमत**: AI संदेशों और इमेज की दैनिक और मासिक सीमाओं के साथ मुफ़्त, और साइन इन करने पर फ़ाइलों के लिए 500 MB स्टोरेज। NoteFable Pro (अपने-आप रिन्यू होने वाली मासिक सदस्यता) सीमा को हर महीने 2,000 संदेश और 60 इमेज (रोज़ 10 इमेज तक) तक और स्टोरेज को 10 GB तक बढ़ाता है। सदस्यता लेने से पहले ऐप में कीमत दिखाई जाती है। भुगतान आपके Apple खाते से लिया जाता है, और अवधि खत्म होने से कम से कम 24 घंटे पहले रद्द न करने पर सदस्यता अपने-आप रिन्यू होती है; Apple खाते की सेटिंग में इसे मैनेज या रद्द करें। कोई विज्ञापन नहीं। उपयोग की शर्तें: https://notefable.com/terms

## Arabic

- **العنوان الفرعي**: ملاحظات وشرائح وسبورات
- **النص الترويجي**: اكتب سؤالك أو أمْلِه وسيختار وضع Auto النموذج لك. احفظ الإجابة كملاحظة أو حوّلها إلى شرائح أو اطلب من الذكاء الاصطناعي رسم مخطط على السبورة.
- **الكلمات المفتاحية**: دراسة,دفتر,عرض تقديمي,خريطة ذهنية,مساعد,واجبات,pdf,طلاب
- **تسجيل الدخول على iOS**: جرّبه دون حساب. سجّل الدخول باستخدام Apple لمزامنة المحادثات ومساحة العمل بين iPhone وiPad، أو عبر Google أو برمز عبر البريد الإلكتروني لمزامنتها مع notefable.com أيضًا.
- **السعر على iOS**: مجاني مع حدود يومية وشهرية لرسائل وصور الذكاء الاصطناعي، و500 MB لتخزين ملفاتك عند تسجيل الدخول. يرفع NoteFable Pro (اشتراك شهري يتجدد تلقائيًا) الحدود إلى 2,000 رسالة و60 صورة شهريًا (حتى 10 صور يوميًا) والتخزين إلى 10 GB. يظهر السعر في التطبيق قبل الاشتراك. تُحصَّل المدفوعات من حساب Apple الخاص بك، ويتجدد الاشتراك تلقائيًا ما لم تلغِه قبل 24 ساعة على الأقل من نهاية الفترة؛ يمكنك إدارته أو إلغاؤه من إعدادات حساب Apple. بلا إعلانات. شروط الاستخدام: https://notefable.com/terms

## Turkish

- **Alt başlık**: Not, slayt ve beyaz tahta
- **Tanıtım metni**: Sorunu yaz veya sesle gir. Auto senin için modeli seçsin. Yanıtı not olarak kaydet, slayta dönüştür ya da yapay zekâdan beyaz tahtaya şema çizmesini iste.
- **Anahtar kelimeler**: ders,defter,sunum,diyagram,zihin haritası,asistan,öğrenme,ödev,pdf,markdown,öğrenci
- **iOS'ta giriş**: Hesap açmadan dene. Apple ile giriş yaparsan sohbetlerin ve Çalışma alanın iPhone ile iPad arasında eşitlenir; Google ya da e-posta koduyla giriş yaparsan notefable.com ile de eşitlenir.
- **iOS fiyatı**: Yapay zekâ mesajları ve görselleri için günlük ve aylık sınırlarla ücretsiz; oturum açınca dosyaların için 500 MB depolama alanı. NoteFable Pro (otomatik yenilenen aylık abonelik) sınırları ayda 2.000 mesaj ve 60 görsele (günde en fazla 10 görsel), depolamayı da 10 GB'a çıkarır. Fiyat, abone olmadan önce uygulamada gösterilir. Ödeme Apple Hesabından alınır ve dönem bitiminden en az 24 saat önce iptal edilmezse abonelik otomatik yenilenir; Apple Hesabı ayarlarından yönetebilir veya iptal edebilirsin. Reklam yok. Kullanım Koşulları: https://notefable.com/terms

## Russian

- **Подзаголовок**: Заметки, слайды и доски
- **Рекламный текст**: Напишите или продиктуйте вопрос. Auto выберет модель за вас. Сохраните ответ в заметке, превратите его в слайды или попросите ИИ нарисовать схему на доске.
- **Ключевые слова**: учеба,презентация,майнд-карта,конспект,ассистент,pdf
- **Вход в iOS**: Попробуйте без аккаунта. Войдите с Apple, чтобы синхронизировать чаты и «Пространство» между iPhone и iPad, или через Google либо по коду из письма, чтобы синхронизировать их и с notefable.com.
- **Цена в iOS**: Бесплатно, с дневными и месячными лимитами на сообщения и изображения ИИ и 500 MB для ваших файлов после входа. NoteFable Pro (ежемесячная подписка с автопродлением) повышает лимиты до 2000 сообщений и 60 изображений в месяц (до 10 изображений в день), а хранилище — до 10 GB. Цена показывается в приложении до оформления. Оплата списывается с вашей учётной записи Apple, подписка продлевается автоматически, если не отменить её как минимум за 24 часа до конца периода; управлять подпиской и отменить её можно в настройках учётной записи Apple. Без рекламы. Условия использования: https://notefable.com/terms
