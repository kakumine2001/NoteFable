// 原生 iOS 的界面文案（mobile/ios/NoteFable/Resources/<语言>.lproj/Localizable.strings）。
// 不另外维护一份：从 Android 的字符串资源（res/values*/strings*.xml，17 种语言）逐条转换。键就是 Android 的资源名，
// 只有 iOS 才需要的少数几条写在下面的 IOS_ONLY_STRINGS 里。
// Swift 端用 L("键", 参数…) 读（mobile/ios/NoteFable/Core/Text/L10n.swift）。
// 权限说明（系统弹窗里显示的 Info.plist 的 …UsageDescription）按语言写进同一目录的 InfoPlist.strings（下面的 INFO_PLIST_STRINGS）。
// 值去掉 XML 转义和 Android 转义（\'、\n、"…" 包裹等，规则同 aapt2），占位符（%1$s / %2$d）和 %% 原样保留：
// L10n.format 自己替换它们，不走 String(format:)。遇到没处理过的写法（plurals、数组、内嵌标签、不认识的转义）直接报错。
// 生成：npx tsx scripts/gen-ios-strings.ts；src/lib/ios-strings.test.ts 在文件过期时失败。
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { LOCALES, type Locale } from "../src/lib/i18n/locale";
import { defaultStringXmlFileNames, NATIVE_LOCALE_RES_DIRS, NATIVE_RES_DIR, unescapeAndroidString } from "./native-strings";

const root = path.resolve(import.meta.dirname, "..");
export const IOS_RESOURCES_DIR = path.join(root, "mobile", "ios", "NoteFable", "Resources");
export const IOS_STRINGS_FILE = "Localizable.strings";
export const IOS_INFO_PLIST_STRINGS_FILE = "InfoPlist.strings";

// 网页 Locale → iOS 的 lproj 名（和 mobile/ios/Support/Info.plist 的 CFBundleLocalizations、AppLanguage.swift 一致）。
export const IOS_LPROJ: Record<Locale, string> = {
  en: "en",
  zh: "zh-Hans",
  "zh-Hant": "zh-Hant",
  ja: "ja",
  ko: "ko",
  es: "es",
  fr: "fr",
  de: "de",
  "pt-BR": "pt-BR",
  it: "it",
  id: "id",
  vi: "vi",
  th: "th",
  hi: "hi",
  ar: "ar",
  tr: "tr",
  ru: "ru",
};

export function iosStringsPath(locale: Locale): string {
  return path.join(IOS_RESOURCES_DIR, `${IOS_LPROJ[locale]}.lproj`, IOS_STRINGS_FILE);
}

export function iosInfoPlistStringsPath(locale: Locale): string {
  return path.join(IOS_RESOURCES_DIR, `${IOS_LPROJ[locale]}.lproj`, IOS_INFO_PLIST_STRINGS_FILE);
}

export type AndroidStringEntry = { name: string; raw: string; translatable: boolean };

/** 一个 strings*.xml 里的全部 <string>，按出现顺序。<string> 以外的元素（plurals、string-array…）报错。 */
export function parseAndroidStringsXml(xml: string, label: string): AndroidStringEntry[] {
  const body = xml.replace(/\r\n/g, "\n").replace(/<!--[\s\S]*?-->/g, "");
  const wrapper = /^\s*<\?xml[^>]*\?>\s*<resources(?:\s[^>]*)?>([\s\S]*)<\/resources>\s*$/.exec(body);
  if (!wrapper) throw new Error(`${label}: expected an XML declaration and one <resources> element`);
  const entries: AndroidStringEntry[] = [];
  const names = new Set<string>();
  const rest = wrapper[1].replace(/<string(\s[^>]*)?>([\s\S]*?)<\/string>/g, (_, attrs: string | undefined, raw: string) => {
    const attributes = new Map<string, string>();
    const leftover = (attrs ?? "").replace(/\s+([\w:.-]+)\s*=\s*"([^"]*)"/g, (__, key: string, value: string) => {
      attributes.set(key, value);
      return "";
    });
    if (leftover.trim()) throw new Error(`${label}: cannot read the attributes of <string${attrs}>`);
    const name = attributes.get("name");
    if (!name || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(name)) throw new Error(`${label}: <string> without a usable name (${name ?? ""})`);
    for (const key of attributes.keys()) {
      if (key !== "name" && key !== "translatable") throw new Error(`${label}:${name}: unsupported attribute ${key}`);
    }
    const translatable = attributes.get("translatable") ?? "true";
    if (translatable !== "true" && translatable !== "false") throw new Error(`${label}:${name}: translatable="${translatable}"`);
    if (names.has(name)) throw new Error(`${label}: duplicate string ${name}`);
    names.add(name);
    entries.push({ name, raw, translatable: translatable === "true" });
    return "";
  });
  if (rest.trim()) throw new Error(`${label}: unsupported content: ${rest.trim().slice(0, 80)}`);
  return entries;
}

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** XML 解析器交给 aapt2 的文字：实体换成字符。标签（<b>、<xliff:g>、CDATA）不支持。 */
function decodeXmlText(raw: string, label: string): string {
  if (raw.includes("<")) throw new Error(`${label}: markup inside a string is not supported`);
  return raw.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[A-Za-z]+);|&/g, (whole: string, ref: string | undefined) => {
    if (ref === undefined) throw new Error(`${label}: bare "&"`);
    if (ref.startsWith("#x")) return String.fromCodePoint(parseInt(ref.slice(2), 16));
    if (ref.startsWith("#")) return String.fromCodePoint(parseInt(ref.slice(1), 10));
    if (!Object.hasOwn(XML_ENTITIES, ref)) throw new Error(`${label}: unknown entity ${whole}`);
    return XML_ENTITIES[ref];
  });
}

const ANDROID_SPACE = /[ \t\n\v\f\r]/;

/**
 * Android 运行时 getString() 得到的文字（aapt2 ResourceUtils::StringBuilder 的规则）：
 * 引号外的 ASCII 空白压成一个空格并去掉首尾；没转义的 " 是"原样保留空白"的开关，本身不输出；
 * 反斜杠转义 \n \t \' \" \\ \@ \? \# \uXXXX。引号外没转义的 '、不认识的转义、资源引用（@… / ?…）都报错。
 */
export function androidStringValue(raw: string, label: string): string {
  const text = decodeXmlText(raw, label);
  const first = text.replace(/^[ \t\n\v\f\r]+/, "")[0];
  if (first === "@" || first === "?") throw new Error(`${label}: resource references are not supported (escape a leading ${first} as \\${first})`);

  // soft = 引号外、没转义的空白（要压缩 / 去掉的那种）。
  const pieces: { char: string; soft: boolean }[] = [];
  let quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === "\\") {
      const next = text[index + 1];
      if (next === "n") pieces.push({ char: "\n", soft: false });
      else if (next === "t") pieces.push({ char: "\t", soft: false });
      else if (next !== undefined && "'\"\\@?#".includes(next)) pieces.push({ char: next, soft: false });
      else if (next === "u") {
        const hex = text.slice(index + 2, index + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error(`${label}: bad \\u escape`);
        pieces.push({ char: String.fromCharCode(parseInt(hex, 16)), soft: false });
        index += 4;
      } else throw new Error(`${label}: unknown escape \\${next ?? ""}`);
      index++;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && char === "'") {
      throw new Error(`${label}: unescaped apostrophe`);
    } else {
      pieces.push({ char, soft: !quoted && ANDROID_SPACE.test(char) });
    }
  }
  if (quoted) throw new Error(`${label}: unterminated quote`);

  let value = "";
  let space = false;
  for (const piece of pieces) {
    if (piece.soft) {
      space = value.length > 0;
      continue;
    }
    if (space) value += " ";
    space = false;
    value += piece.char;
  }
  return value;
}

/**
 * 值里的占位符（%1$s / %2$d，按出现顺序）。Swift 端的 L10n.format 只认这两种和 %%：
 * 不带序号的 %s / %d 之类报错；带占位符的句子里单独的 % 也报错（Android 的 String.format 同样会失败）。
 */
export function formatSpecs(value: string, label = "value"): string[] {
  const specs: string[] = [];
  const lone: number[] = [];
  for (let index = 0; index < value.length; index++) {
    if (value[index] !== "%") continue;
    if (value[index + 1] === "%") {
      index++;
      continue;
    }
    const spec = /^%\d+\$[sd]/.exec(value.slice(index, index + 16));
    if (spec) {
      specs.push(spec[0]);
      index += spec[0].length - 1;
    } else lone.push(index);
  }
  for (const index of lone) {
    const next = value[index + 1] ?? "";
    if (specs.length > 0 || /[A-Za-z0-9.,+#(-]/.test(next)) {
      throw new Error(`${label}: unsupported format specifier at "${value.slice(index, index + 6)}" (use %1$s / %1$d, or %% for a literal percent sign)`);
    }
  }
  return specs;
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?:[^\ud800-\udbff]|^)[\udc00-\udfff]/;

/** .strings 的双引号字符串里的写法。 */
export function escapeStringsValue(value: string, label: string): string {
  if (LONE_SURROGATE.test(value)) throw new Error(`${label}: lone surrogate`);
  let out = "";
  for (const char of value) {
    if (char === "\\") out += "\\\\";
    else if (char === '"') out += '\\"';
    else if (char === "\n") out += "\\n";
    else if (char === "\t") out += "\\t";
    else if (char === "\r") out += "\\r";
    else if (char < " " || char === "\x7f") throw new Error(`${label}: control character U+${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
    else out += char;
  }
  return out;
}

export type IosStringEntry = { key: string; value: string; file: string };

/** 生成文件里 iOS 专有文案那一段的标题。 */
export const IOS_ONLY_SECTION = "iOS only (scripts/ios-strings.ts)";

/**
 * 只有 iOS 用的文案：Android 交给系统选择器、网页交给浏览器的地方，iOS 要自己列出来。
 * 用的是 iOS 系统自己的说法（Safari 选文件时的那几项），17 种语言都要写。键不能和 Android 的资源名重复。
 */
export const IOS_ONLY_STRINGS: Record<string, Record<Locale, string>> = {
  ios_restore_purchases: {"en":"Restore Purchases","zh":"恢复购买","zh-Hant":"恢復購買","ja":"購入を復元","ko":"구입 복원","es":"Restaurar compras","fr":"Restaurer les achats","de":"Käufe wiederherstellen","pt-BR":"Restaurar compras","it":"Ripristina acquisti","id":"Pulihkan Pembelian","vi":"Khôi phục giao dịch mua","th":"กู้คืนการซื้อ","hi":"खरीदारी बहाल करें","ar":"استعادة المشتريات","tr":"Satın Alımları Geri Yükle","ru":"Восстановить покупки"},
  ios_no_purchases: {"en":"No active App Store subscription was found.","zh":"没有找到有效的 App Store 订阅。","zh-Hant":"沒有找到有效的 App Store 訂閱。","ja":"有効な App Store のサブスクリプションが見つかりませんでした。","ko":"활성 App Store 구독을 찾을 수 없습니다.","es":"No se encontró una suscripción activa de App Store.","fr":"Aucun abonnement App Store actif n’a été trouvé.","de":"Kein aktives App Store-Abonnement gefunden.","pt-BR":"Nenhuma assinatura ativa da App Store foi encontrada.","it":"Nessun abbonamento App Store attivo trovato.","id":"Tidak ditemukan langganan App Store aktif.","vi":"Không tìm thấy gói đăng ký App Store đang hoạt động.","th":"ไม่พบการสมัครสมาชิก App Store ที่ใช้งานอยู่","hi":"कोई सक्रिय App Store सदस्यता नहीं मिली।","ar":"لم يتم العثور على اشتراك نشط في App Store.","tr":"Etkin App Store aboneliği bulunamadı.","ru":"Активная подписка App Store не найдена."},
  ios_subscription_conflict: {"en":"You already have Pro. Manage the separate purchase in App Store subscriptions.","zh":"你已经有 Pro。请在 App Store 订阅中管理这笔单独的购买。","zh-Hant":"你已經有 Pro。請在 App Store 訂閱中管理這筆單獨的購買。","ja":"すでに Pro を利用中です。別途購入した分は App Store のサブスクリプションで管理できます。","ko":"이미 Pro를 이용 중입니다. 별도 구매는 App Store 구독에서 관리하세요.","es":"Ya tienes Pro. Gestiona la compra adicional en las suscripciones de App Store.","fr":"Vous avez déjà Pro. Gérez cet achat séparé dans les abonnements App Store.","de":"Du hast bereits Pro. Verwalte den getrennten Kauf in den App Store-Abonnements.","pt-BR":"Você já tem o Pro. Gerencie a compra separada nas assinaturas da App Store.","it":"Hai già Pro. Gestisci l’acquisto separato negli abbonamenti App Store.","id":"Anda sudah memiliki Pro. Kelola pembelian terpisah di langganan App Store.","vi":"Bạn đã có Pro. Quản lý giao dịch mua riêng trong phần đăng ký App Store.","th":"คุณมี Pro อยู่แล้ว จัดการการซื้อแยกในรายการสมัครสมาชิก App Store","hi":"आपके पास पहले से Pro है। अलग खरीदारी को App Store की सदस्यताओं में प्रबंधित करें।","ar":"لديك Pro بالفعل. يمكنك إدارة عملية الشراء المنفصلة في اشتراكات App Store.","tr":"Zaten Pro aboneliğin var. Ayrı satın alımı App Store aboneliklerinden yönet.","ru":"У вас уже есть Pro. Управляйте отдельной покупкой в подписках App Store."},
  // 点“添加文件或照片”后先选来源（ChatAttachmentPicker.swift）。
  attach_source_photos: {
    en: "Photo Library", zh: "照片图库", "zh-Hant": "照片圖庫", ja: "写真ライブラリ", ko: "사진 보관함", es: "Fototeca",
    fr: "Photothèque", de: "Fotomediathek", "pt-BR": "Fototeca", it: "Libreria foto", id: "Perpustakaan Foto",
    vi: "Thư viện ảnh", th: "คลังรูปภาพ", hi: "फ़ोटो लाइब्रेरी", ar: "مكتبة الصور", tr: "Fotoğraf Arşivi", ru: "Медиатека",
  },
  attach_source_camera: {
    en: "Take Photo", zh: "拍照", "zh-Hant": "拍照", ja: "写真を撮る", ko: "사진 찍기", es: "Hacer foto",
    fr: "Prendre une photo", de: "Foto aufnehmen", "pt-BR": "Tirar Foto", it: "Scatta foto", id: "Ambil Foto",
    vi: "Chụp ảnh", th: "ถ่ายรูป", hi: "फ़ोटो लें", ar: "التقاط صورة", tr: "Fotoğraf Çek", ru: "Снять фото",
  },
  attach_source_files: {
    en: "Choose Files", zh: "选取文件", "zh-Hant": "選擇檔案", ja: "ファイルを選択", ko: "파일 선택", es: "Seleccionar archivos",
    fr: "Choisir des fichiers", de: "Dateien auswählen", "pt-BR": "Escolher Arquivos", it: "Scegli file", id: "Pilih File",
    vi: "Chọn tệp", th: "เลือกไฟล์", hi: "फ़ाइलें चुनें", ar: "اختيار ملفات", tr: "Dosya Seç", ru: "Выбрать файлы",
  },
  // 保存生成的图片时没有“添加照片”的权限（GeneratedImages.swift）。
  photos_access_denied: {
    en: "Allow NoteFable to add to your photo library in Settings, then try again.",
    zh: "请在“设置”中允许 NoteFable 向照片图库添加照片，然后重试。",
    "zh-Hant": "請在「設定」中允許 NoteFable 將照片加入照片圖庫，然後再試一次。",
    ja: "「設定」で NoteFable に写真の追加を許可してから、もう一度お試しください。",
    ko: "설정에서 NoteFable이 사진을 추가하도록 허용한 다음 다시 시도하세요.",
    es: "Permite que NoteFable añada fotos en Ajustes y vuelve a intentarlo.",
    fr: "Autorisez NoteFable à ajouter des photos dans Réglages, puis réessayez.",
    de: "Erlaube NoteFable in den Einstellungen, Fotos hinzuzufügen, und versuche es erneut.",
    "pt-BR": "Permita que o NoteFable adicione fotos nos Ajustes e tente novamente.",
    it: "Consenti a NoteFable di aggiungere foto in Impostazioni, poi riprova.",
    id: "Izinkan NoteFable menambahkan foto di Pengaturan, lalu coba lagi.",
    vi: "Hãy cho phép NoteFable thêm ảnh trong Cài đặt, rồi thử lại.",
    th: "อนุญาตให้ NoteFable เพิ่มรูปภาพในการตั้งค่า แล้วลองอีกครั้ง",
    hi: "सेटिंग्स में NoteFable को फ़ोटो जोड़ने की अनुमति दें, फिर दोबारा कोशिश करें।",
    ar: "اسمح لـ NoteFable بإضافة الصور من الإعدادات، ثم حاول مرة أخرى.",
    tr: "Ayarlar’dan NoteFable’ın fotoğraf eklemesine izin verin, sonra yeniden deneyin.",
    ru: "Разрешите NoteFable добавлять фото в Настройках и повторите попытку.",
  },
  // 首次使用 AI 前的第三方 AI 数据共享告知与同意弹窗（App Store 审核指南 5.1.2(i)，AiConsentSheet.swift / SettingsScreen.swift）。
  ios_ai_consent_title: {
    en: "Share data with third-party AI?",
    zh: "允许向第三方 AI 发送内容？",
    "zh-Hant": "允許向第三方 AI 傳送內容？",
    ja: "サードパーティ AI にデータを送信しますか？",
    ko: "서드파티 AI에 데이터를 전송할까요?",
    es: "¿Compartir datos con IA de terceros?",
    fr: "Partager des données avec des IA tierces ?",
    de: "Daten an Drittanbieter-KI senden?",
    "pt-BR": "Compartilhar dados com IA de terceiros?",
    it: "Condividere i dati con IA di terze parti?",
    id: "Bagikan data ke AI pihak ketiga?",
    vi: "Chia sẻ dữ liệu với AI bên thứ ba?",
    th: "แชร์ข้อมูลกับ AI ของบุคคลที่สามหรือไม่?",
    hi: "तृतीय-पक्ष AI के साथ डेटा साझा करें?",
    ar: "هل تريد مشاركة البيانات مع ذكاء اصطناعي خارجي؟",
    tr: "Üçüncü taraf yapay zeka ile veri paylaşılsın mı?",
    ru: "Передавать данные стороннему ИИ?",
  },
  ios_ai_consent_body: {
    en: "To generate replies, images, and page edits, and to power meaning-based search, NoteFable sends your messages, attachments, custom instructions, and referenced or saved Workspace content to OpenAI, Anthropic, Google, or DeepSeek depending on the feature and model you choose. When you use voice input, NoteFable sends your recording to Google for transcription. In Auto, Google uses request excerpts to help select a model and may rank relevant material or check drafts. For unclear image requests, Google may receive a small reference preview.",
    zh: "为了生成回答、图片和页面编辑建议，以及提供按意思搜索功能，NoteFable 会根据你使用的功能和选择的模型，将你的消息、附件、自定义指令以及引用或保存的工作区内容发送给 OpenAI、Anthropic、Google 或 DeepSeek。使用语音输入时，NoteFable 会将录音发送给 Google 转写为文字。自动模式下，Google 会根据部分请求内容协助选模型，也可能对相关资料排序或检查草稿。生图要求不明确时，Google 还可能收到参考图缩略图。",
    "zh-Hant": "為了產生回答、圖片與頁面編輯建議，以及提供語意搜尋功能，NoteFable 會根據你使用的功能與選擇的模型，將你的訊息、附件、自訂指令以及引用或儲存的工作區內容傳送給 OpenAI、Anthropic、Google 或 DeepSeek。使用語音輸入時，NoteFable 會將錄音傳送給 Google 轉成文字。自動模式下，Google 會根據部分請求內容協助選擇模型，也可能為相關資料排序或檢查草稿。圖片需求不明確時，Google 也可能收到參考圖的縮圖。",
    ja: "回答や画像の生成、ページの編集提案、意味検索を行うため、NoteFable は利用する機能や選択したモデルに応じて、メッセージ、添付ファイル、カスタム指示、参照・保存したワークスペースの内容を OpenAI、Anthropic、Google、または DeepSeek に送信します。音声入力を使うと、NoteFable は文字起こしのために録音を Google に送信します。自動モードでは、Google が依頼の一部を基にモデルの選択を支援し、関連資料の並べ替えや下書きの確認を行うことがある。画像の依頼が曖昧な場合は、参考画像の縮小版を Google に送ることがある。",
    ko: "답변·이미지 생성, 페이지 편집 제안 및 의미 기반 검색을 제공하기 위해 NoteFable은 사용하는 기능과 선택한 모델에 따라 메시지, 첨부 파일, 맞춤 지침, 참조하거나 저장한 워크스페이스 내용을 OpenAI, Anthropic, Google 또는 DeepSeek으로 전송합니다. 음성 입력을 사용하면 NoteFable은 녹음한 음성을 텍스트로 변환하기 위해 Google에 전송합니다. 자동 모드에서 Google은 요청의 일부를 바탕으로 모델 선택을 돕고 관련 자료의 순위를 매기거나 초안을 검토할 수 있습니다. 이미지 요청이 모호하면 Google에 참고 이미지의 축소판을 보낼 수 있습니다.",
    es: "Para generar respuestas, imágenes y ediciones de páginas, así como ofrecer búsqueda semántica, NoteFable envía tus mensajes, archivos adjuntos, instrucciones personalizadas y el contenido referenciado o guardado de tu Workspace a OpenAI, Anthropic, Google o DeepSeek según la función y el modelo que elijas. Cuando usas el dictado, NoteFable envía la grabación a Google para que la transcriba. En modo automático, Google usa fragmentos de la solicitud para ayudar a elegir el modelo y puede ordenar material relevante o revisar borradores. Si la petición de imagen es ambigua, Google puede recibir una miniatura de referencia.",
    fr: "Pour générer des réponses, des images et des modifications de page, ainsi que pour la recherche sémantique, NoteFable envoie vos messages, pièces jointes, instructions personnalisées et contenus référencés ou enregistrés de votre Workspace à OpenAI, Anthropic, Google ou DeepSeek selon la fonctionnalité et le modèle choisis. Si vous utilisez la saisie vocale, NoteFable envoie votre enregistrement à Google pour le transcrire. En mode automatique, Google utilise des extraits de la demande pour aider au choix du modèle et peut classer les documents pertinents ou vérifier les brouillons. Si la demande d’image est ambiguë, Google peut recevoir une miniature de référence.",
    de: "Um Antworten, Bilder und Seitenbearbeitungen zu erzeugen sowie die semantische Suche bereitzustellen, sendet NoteFable je nach Funktion und gewähltem Modell deine Nachrichten, Anhänge, benutzerdefinierten Anweisungen sowie verknüpfte oder gespeicherte Workspace-Inhalte an OpenAI, Anthropic, Google oder DeepSeek. Bei der Spracheingabe sendet NoteFable deine Aufnahme zur Transkription an Google. Im Automatikmodus unterstützt Google die Modellauswahl anhand von Anfrageauszügen und kann relevante Inhalte sortieren oder Entwürfe prüfen. Bei unklaren Bildanfragen kann Google ein verkleinertes Referenzbild erhalten.",
    "pt-BR": "Para gerar respostas, imagens e edições de páginas, além de oferecer busca semântica, o NoteFable envia suas mensagens, anexos, instruções personalizadas e conteúdos referenciados ou salvos do Workspace para a OpenAI, Anthropic, Google ou DeepSeek, conforme o recurso e o modelo escolhidos. Quando você usa o ditado, o NoteFable envia a gravação ao Google para transcrição. No modo automático, o Google usa trechos do pedido para ajudar a escolher o modelo e pode classificar materiais relevantes ou verificar rascunhos. Se o pedido de imagem for ambíguo, o Google poderá receber uma miniatura de referência.",
    it: "Per generare risposte, immagini e modifiche alle pagine, oltre alla ricerca semantica, NoteFable invia i tuoi messaggi, allegati, istruzioni personalizzate e contenuti del Workspace citati o salvati a OpenAI, Anthropic, Google o DeepSeek in base alla funzione e al modello scelti. Quando usi la dettatura, NoteFable invia la registrazione a Google per la trascrizione. In modalità automatica, Google usa estratti della richiesta per aiutare a scegliere il modello e può ordinare i materiali pertinenti o controllare le bozze. Se la richiesta di un’immagine è ambigua, Google può ricevere una miniatura di riferimento.",
    id: "Untuk membuat jawaban, gambar, dan suntingan halaman, serta mendukung pencarian berbasis makna, NoteFable mengirim pesan, lampiran, instruksi khusus, dan konten Workspace yang dirujuk atau disimpan ke OpenAI, Anthropic, Google, atau DeepSeek sesuai fitur dan model yang Anda pilih. Saat Anda menggunakan input suara, NoteFable mengirim rekaman ke Google untuk ditranskripsikan. Dalam mode otomatis, Google menggunakan cuplikan permintaan untuk membantu memilih model dan dapat mengurutkan materi terkait atau memeriksa draf. Jika permintaan gambar kurang jelas, Google dapat menerima gambar mini referensi.",
    vi: "Để tạo câu trả lời, hình ảnh, đề xuất chỉnh sửa trang và hỗ trợ tìm kiếm theo ngữ nghĩa, NoteFable sẽ gửi tin nhắn, tệp đính kèm, hướng dẫn tùy chỉnh và nội dung Workspace được tham chiếu hoặc đã lưu tới OpenAI, Anthropic, Google hoặc DeepSeek tùy theo tính năng và mô hình bạn chọn. Khi bạn nhập liệu bằng giọng nói, NoteFable gửi bản ghi âm đến Google để chuyển thành văn bản. Ở chế độ tự động, Google dùng trích đoạn yêu cầu để hỗ trợ chọn mô hình và có thể xếp hạng tài liệu liên quan hoặc kiểm tra bản nháp. Nếu yêu cầu tạo ảnh chưa rõ, Google có thể nhận ảnh tham chiếu thu nhỏ.",
    th: "เพื่อสร้างคำตอบ รูปภาพ การแก้ไขหน้า และรองรับการค้นหาตามความหมาย NoteFable จะส่งข้อความ ไฟล์แนบ คำสั่งกำหนดเอง และเนื้อหาใน Workspace ที่อ้างอิงหรือบันทึกไว้ไปยัง OpenAI, Anthropic, Google หรือ DeepSeek ตามฟีเจอร์และโมเดลที่คุณเลือก เมื่อคุณป้อนข้อความด้วยเสียง NoteFable จะส่งเสียงที่บันทึกไปให้ Google ถอดเสียงเป็นข้อความ ในโหมดอัตโนมัติ Google ใช้บางส่วนของคำขอเพื่อช่วยเลือกโมเดล และอาจจัดอันดับเนื้อหาที่เกี่ยวข้องหรือตรวจสอบฉบับร่าง หากคำขอสร้างภาพไม่ชัดเจน Google อาจได้รับภาพอ้างอิงขนาดย่อ",
    hi: "उत्तर, चित्र और पृष्ठ संपादन तैयार करने तथा अर्थ-आधारित खोज चलाने के लिए, NoteFable आपके चुने गए फ़ीचर और मॉडल के आधार पर आपके संदेश, अटैचमेंट, कस्टम निर्देश और संदर्भित या सहेजी गई Workspace सामग्री को OpenAI, Anthropic, Google या DeepSeek को भेजता है। वॉइस इनपुट का इस्तेमाल करने पर NoteFable आपकी रिकॉर्डिंग को टेक्स्ट में बदलने के लिए Google को भेजता है। ऑटो मोड में Google अनुरोध के अंशों से मॉडल चुनने में मदद करता है और संबंधित सामग्री को क्रम में लगा सकता है या ड्राफ़्ट जाँच सकता है। अगर इमेज का अनुरोध स्पष्ट न हो, तो Google को संदर्भ इमेज का छोटा रूप मिल सकता है।",
    ar: "لإنشاء الردود والصور وتعديلات الصفحات، ولتشغيل البحث الدلالي، يرسل NoteFable رسائلك ومرفقاتك وتعليماتك المخصّصة ومحتوى Workspace المُشار إليه أو المحفوظ إلى OpenAI أو Anthropic أو Google أو DeepSeek بحسب الميزة والنموذج الذي تختاره. عند استخدام الإدخال الصوتي، يرسل NoteFable تسجيلك إلى Google لتحويله إلى نص. في الوضع التلقائي، تستخدم Google مقتطفات من الطلب للمساعدة في اختيار النموذج، وقد ترتّب المواد ذات الصلة أو تراجع المسودات. إذا كان طلب الصورة غير واضح، فقد تتلقى Google نسخة مصغّرة من الصورة المرجعية.",
    tr: "Yanıtlar, görseller ve sayfa düzenlemeleri oluşturmak ile anlam tabanlı aramayı çalıştırmak için NoteFable; seçtiğiniz özellik ve modele göre mesajlarınızı, eklerinizi, özel talimatlarınızı ve referans verilen ya da kaydedilen Workspace içeriklerinizi OpenAI, Anthropic, Google veya DeepSeek’e gönderir. Sesle girişi kullandığınızda NoteFable, kaydınızı metne dönüştürülmesi için Google’a gönderir. Otomatik modda Google, isteğin bazı bölümlerini kullanarak model seçimine yardımcı olur, ilgili içerikleri sıralayabilir veya taslakları kontrol edebilir. Görsel isteği belirsizse Google’a referans görselin küçük bir kopyası gönderilebilir.",
    ru: "Чтобы создавать ответы, изображения и правки страниц, а также обеспечивать смысловой поиск, NoteFable отправляет ваши сообщения, вложения, пользовательские инструкции и упомянутые или сохранённые материалы Workspace в OpenAI, Anthropic, Google или DeepSeek в зависимости от выбранной функции и модели. При голосовом вводе NoteFable отправляет вашу запись в Google для преобразования речи в текст. В автоматическом режиме Google использует фрагменты запроса для подбора модели и может ранжировать материалы или проверять черновики. Если запрос на создание изображения неоднозначен, Google может получить миниатюру образца.",
  },
  ios_ai_consent_revoke_hint: {
    en: "You can change this anytime in Settings → General.",
    zh: "你可以随时在“设置 → 通用”中更改此选项。",
    "zh-Hant": "你可以隨時在「設定 → 一般」中變更此選項。",
    ja: "この設定は「設定 → 一般」からいつでも変更できます。",
    ko: "설정 → 일반에서 언제든지 변경할 수 있습니다.",
    es: "Puedes cambiar esto en cualquier momento en Ajustes → General.",
    fr: "Vous pouvez modifier ce choix à tout moment dans Réglages → Général.",
    de: "Du kannst dies jederzeit unter Einstellungen → Allgemein ändern.",
    "pt-BR": "Você pode alterar isso a qualquer momento em Configurações → Geral.",
    it: "Puoi modificare questa scelta in qualsiasi momento in Impostazioni → Generali.",
    id: "Anda dapat mengubahnya kapan saja di Pengaturan → Umum.",
    vi: "Bạn có thể thay đổi lựa chọn này bất cứ lúc nào trong Cài đặt → Chung.",
    th: "คุณสามารถเปลี่ยนการตั้งค่านี้ได้ทุกเมื่อที่ การตั้งค่า → ทั่วไป",
    hi: "आप इसे कभी भी सेटिंग्स → सामान्य में बदल सकते हैं।",
    ar: "يمكنك تغيير هذا الخيار في أي وقت من الإعدادات ← عام.",
    tr: "Bunu dilediğiniz zaman Ayarlar → Genel bölümünden değiştirebilirsiniz.",
    ru: "Вы можете изменить это в любой момент в разделе Настройки → Основные.",
  },
  ios_ai_consent_allow: {
    en: "Agree & continue",
    zh: "同意并继续",
    "zh-Hant": "同意並繼續",
    ja: "同意して続ける",
    ko: "동의하고 계속",
    es: "Aceptar y continuar",
    fr: "Accepter et continuer",
    de: "Zustimmen & fortfahren",
    "pt-BR": "Concordar e continuar",
    it: "Accetta e continua",
    id: "Setuju & lanjutkan",
    vi: "Đồng ý và tiếp tục",
    th: "ยอมรับและดำเนินการต่อ",
    hi: "सहमत हों और जारी रखें",
    ar: "موافق ومتابعة",
    tr: "Kabul et ve devam et",
    ru: "Согласиться и продолжить",
  },
  ios_ai_consent_decline: {
    en: "Not now",
    zh: "暂不使用",
    "zh-Hant": "暫不使用",
    ja: "今はしない",
    ko: "나중에",
    es: "Ahora no",
    fr: "Pas maintenant",
    de: "Nicht jetzt",
    "pt-BR": "Agora não",
    it: "Non ora",
    id: "Nanti saja",
    vi: "Để sau",
    th: "ยังไม่ใช่ตอนนี้",
    hi: "अभी नहीं",
    ar: "ليس الآن",
    tr: "Şimdi değil",
    ru: "Не сейчас",
  },
  ios_ai_consent_setting_title: {
    en: "Third-party AI data sharing",
    zh: "向第三方 AI 发送数据",
    "zh-Hant": "向第三方 AI 傳送資料",
    ja: "サードパーティ AI へのデータ送信",
    ko: "서드파티 AI 데이터 공유",
    es: "Compartir datos con IA de terceros",
    fr: "Partage de données avec des IA tierces",
    de: "Datenfreigabe für Drittanbieter-KI",
    "pt-BR": "Compartilhamento com IA de terceiros",
    it: "Condivisione dati con IA di terze parti",
    id: "Berbagi data dengan AI pihak ketiga",
    vi: "Chia sẻ dữ liệu với AI bên thứ ba",
    th: "การแชร์ข้อมูลกับ AI ของบุคคลที่สาม",
    hi: "तृतीय-पक्ष AI डेटा साझाकरण",
    ar: "مشاركة البيانات مع ذكاء اصطناعي خارجي",
    tr: "Üçüncü taraf yapay zeka veri paylaşımı",
    ru: "Передача данных стороннему ИИ",
  },
  ios_ai_consent_setting_help: {
    en: "Allows sending messages, attachments, and Workspace content to OpenAI, Anthropic, Google, or DeepSeek for AI features and meaning-based search. When you use voice input, NoteFable sends your recording to Google for transcription. In Auto, Google uses request excerpts to help select a model and may rank relevant material or check drafts. For unclear image requests, Google may receive a small reference preview.",
    zh: "允许为 AI 功能和按意思搜索将消息、附件和工作区内容发送给 OpenAI、Anthropic、Google 或 DeepSeek。使用语音输入时，NoteFable 会将录音发送给 Google 转写为文字。自动模式下，Google 会根据部分请求内容协助选模型，也可能对相关资料排序或检查草稿。生图要求不明确时，Google 还可能收到参考图缩略图。",
    "zh-Hant": "允許為 AI 功能與語意搜尋將訊息、附件與工作區內容傳送給 OpenAI、Anthropic、Google 或 DeepSeek。使用語音輸入時，NoteFable 會將錄音傳送給 Google 轉成文字。自動模式下，Google 會根據部分請求內容協助選擇模型，也可能為相關資料排序或檢查草稿。圖片需求不明確時，Google 也可能收到參考圖的縮圖。",
    ja: "AI 機能と意味検索のために、メッセージ・添付ファイル・ワークスペースの内容を OpenAI、Anthropic、Google、または DeepSeek に送信することを許可します。音声入力を使うと、NoteFable は文字起こしのために録音を Google に送信します。自動モードでは、Google が依頼の一部を基にモデルの選択を支援し、関連資料の並べ替えや下書きの確認を行うことがある。画像の依頼が曖昧な場合は、参考画像の縮小版を Google に送ることがある。",
    ko: "AI 기능과 의미 기반 검색을 위해 메시지, 첨부 파일 및 워크스페이스 내용을 OpenAI, Anthropic, Google 또는 DeepSeek으로 전송하도록 허용합니다. 음성 입력을 사용하면 NoteFable은 녹음한 음성을 텍스트로 변환하기 위해 Google에 전송합니다. 자동 모드에서 Google은 요청의 일부를 바탕으로 모델 선택을 돕고 관련 자료의 순위를 매기거나 초안을 검토할 수 있습니다. 이미지 요청이 모호하면 Google에 참고 이미지의 축소판을 보낼 수 있습니다.",
    es: "Permite enviar mensajes, archivos adjuntos y contenido del Workspace a OpenAI, Anthropic, Google o DeepSeek para funciones de IA y búsqueda semántica. Cuando usas el dictado, NoteFable envía la grabación a Google para que la transcriba. En modo automático, Google usa fragmentos de la solicitud para ayudar a elegir el modelo y puede ordenar material relevante o revisar borradores. Si la petición de imagen es ambigua, Google puede recibir una miniatura de referencia.",
    fr: "Autorise l’envoi de messages, pièces jointes et contenus du Workspace à OpenAI, Anthropic, Google ou DeepSeek pour les fonctions IA et la recherche sémantique. Si vous utilisez la saisie vocale, NoteFable envoie votre enregistrement à Google pour le transcrire. En mode automatique, Google utilise des extraits de la demande pour aider au choix du modèle et peut classer les documents pertinents ou vérifier les brouillons. Si la demande d’image est ambiguë, Google peut recevoir une miniature de référence.",
    de: "Erlaubt das Senden von Nachrichten, Anhängen und Workspace-Inhalten an OpenAI, Anthropic, Google oder DeepSeek für KI-Funktionen und semantische Suche. Bei der Spracheingabe sendet NoteFable deine Aufnahme zur Transkription an Google. Im Automatikmodus unterstützt Google die Modellauswahl anhand von Anfrageauszügen und kann relevante Inhalte sortieren oder Entwürfe prüfen. Bei unklaren Bildanfragen kann Google ein verkleinertes Referenzbild erhalten.",
    "pt-BR": "Permite enviar mensagens, anexos e conteúdo do Workspace para a OpenAI, Anthropic, Google ou DeepSeek para recursos de IA e busca semântica. Quando você usa o ditado, o NoteFable envia a gravação ao Google para transcrição. No modo automático, o Google usa trechos do pedido para ajudar a escolher o modelo e pode classificar materiais relevantes ou verificar rascunhos. Se o pedido de imagem for ambíguo, o Google poderá receber uma miniatura de referência.",
    it: "Consente l’invio di messaggi, allegati e contenuti del Workspace a OpenAI, Anthropic, Google o DeepSeek per le funzioni IA e la ricerca semantica. Quando usi la dettatura, NoteFable invia la registrazione a Google per la trascrizione. In modalità automatica, Google usa estratti della richiesta per aiutare a scegliere il modello e può ordinare i materiali pertinenti o controllare le bozze. Se la richiesta di un’immagine è ambigua, Google può ricevere una miniatura di riferimento.",
    id: "Mengizinkan pengiriman pesan, lampiran, dan konten Workspace ke OpenAI, Anthropic, Google, atau DeepSeek untuk fitur AI dan pencarian berbasis makna. Saat Anda menggunakan input suara, NoteFable mengirim rekaman ke Google untuk ditranskripsikan. Dalam mode otomatis, Google menggunakan cuplikan permintaan untuk membantu memilih model dan dapat mengurutkan materi terkait atau memeriksa draf. Jika permintaan gambar kurang jelas, Google dapat menerima gambar mini referensi.",
    vi: "Cho phép gửi tin nhắn, tệp đính kèm và nội dung Workspace tới OpenAI, Anthropic, Google hoặc DeepSeek cho các tính năng AI và tìm kiếm theo ngữ nghĩa. Khi bạn nhập liệu bằng giọng nói, NoteFable gửi bản ghi âm đến Google để chuyển thành văn bản. Ở chế độ tự động, Google dùng trích đoạn yêu cầu để hỗ trợ chọn mô hình và có thể xếp hạng tài liệu liên quan hoặc kiểm tra bản nháp. Nếu yêu cầu tạo ảnh chưa rõ, Google có thể nhận ảnh tham chiếu thu nhỏ.",
    th: "อนุญาตให้ส่งข้อความ ไฟล์แนบ และเนื้อหา Workspace ไปยัง OpenAI, Anthropic, Google หรือ DeepSeek สำหรับฟีเจอร์ AI และการค้นหาตามความหมาย เมื่อคุณป้อนข้อความด้วยเสียง NoteFable จะส่งเสียงที่บันทึกไปให้ Google ถอดเสียงเป็นข้อความ ในโหมดอัตโนมัติ Google ใช้บางส่วนของคำขอเพื่อช่วยเลือกโมเดล และอาจจัดอันดับเนื้อหาที่เกี่ยวข้องหรือตรวจสอบฉบับร่าง หากคำขอสร้างภาพไม่ชัดเจน Google อาจได้รับภาพอ้างอิงขนาดย่อ",
    hi: "AI सुविधाओं और अर्थ-आधारित खोज के लिए संदेश, अटैचमेंट और Workspace सामग्री को OpenAI, Anthropic, Google या DeepSeek को भेजने की अनुमति देता है। वॉइस इनपुट का इस्तेमाल करने पर NoteFable आपकी रिकॉर्डिंग को टेक्स्ट में बदलने के लिए Google को भेजता है। ऑटो मोड में Google अनुरोध के अंशों से मॉडल चुनने में मदद करता है और संबंधित सामग्री को क्रम में लगा सकता है या ड्राफ़्ट जाँच सकता है। अगर इमेज का अनुरोध स्पष्ट न हो, तो Google को संदर्भ इमेज का छोटा रूप मिल सकता है।",
    ar: "يسمح بإرسال الرسائل والمرفقات ومحتوى Workspace إلى OpenAI أو Anthropic أو Google أو DeepSeek لميزات الذكاء الاصطناعي والبحث الدلالي. عند استخدام الإدخال الصوتي، يرسل NoteFable تسجيلك إلى Google لتحويله إلى نص. في الوضع التلقائي، تستخدم Google مقتطفات من الطلب للمساعدة في اختيار النموذج، وقد ترتّب المواد ذات الصلة أو تراجع المسودات. إذا كان طلب الصورة غير واضح، فقد تتلقى Google نسخة مصغّرة من الصورة المرجعية.",
    tr: "Yapay zeka özellikleri ve anlam tabanlı arama için mesajların, eklerin ve Workspace içeriklerinin OpenAI, Anthropic, Google veya DeepSeek’e gönderilmesine izin verir. Sesle girişi kullandığınızda NoteFable, kaydınızı metne dönüştürülmesi için Google’a gönderir. Otomatik modda Google, isteğin bazı bölümlerini kullanarak model seçimine yardımcı olur, ilgili içerikleri sıralayabilir veya taslakları kontrol edebilir. Görsel isteği belirsizse Google’a referans görselin küçük bir kopyası gönderilebilir.",
    ru: "Разрешает отправлять сообщения, вложения и материалы Workspace в OpenAI, Anthropic, Google или DeepSeek для функций ИИ и смыслового поиска. При голосовом вводе NoteFable отправляет вашу запись в Google для преобразования речи в текст. В автоматическом режиме Google использует фрагменты запроса для подбора модели и может ранжировать материалы или проверять черновики. Если запрос на создание изображения неоднозначен, Google может получить миниатюру образца.",
  },
};

/**
 * 权限说明：系统在第一次用到相机、麦克风、照片图库时显示（Info.plist 里的是英文原值，en 要和它一样，
 * src/lib/ios-strings.test.ts 核对）。麦克风用于语音输入和拍摄页面视频。
 */
export const INFO_PLIST_STRINGS: Record<string, Record<Locale, string>> = {
  NSCameraUsageDescription: {
    en: "Take photos or videos to attach to your messages or add to your pages.",
    zh: "拍摄照片或视频，用于添加到消息或页面中。",
    "zh-Hant": "拍攝照片或影片，用於加到訊息或頁面中。",
    ja: "メッセージに添付したりページに追加したりする写真や動画を撮影します。",
    ko: "메시지에 첨부하거나 페이지에 추가할 사진 또는 동영상을 촬영합니다.",
    es: "Haz fotos o vídeos para adjuntarlos a tus mensajes o añadirlos a tus páginas.",
    fr: "Prenez des photos ou des vidéos à joindre à vos messages ou à ajouter à vos pages.",
    de: "Nimm Fotos oder Videos auf, um sie an Nachrichten anzuhängen oder zu deinen Seiten hinzuzufügen.",
    "pt-BR": "Tire fotos ou grave vídeos para anexar às suas mensagens ou adicionar às suas páginas.",
    it: "Scatta foto o registra video da allegare ai messaggi o aggiungere alle tue pagine.",
    id: "Ambil foto atau video untuk dilampirkan ke pesan atau ditambahkan ke halaman Anda.",
    vi: "Chụp ảnh hoặc quay video để đính kèm vào tin nhắn hoặc thêm vào trang của bạn.",
    th: "ถ่ายรูปหรือวิดีโอเพื่อแนบกับข้อความหรือเพิ่มลงในหน้าของคุณ",
    hi: "अपने संदेशों में अटैच करने या अपने पेजों में जोड़ने के लिए फ़ोटो या वीडियो लें।",
    ar: "التقط صورًا أو مقاطع فيديو لإرفاقها برسائلك أو إضافتها إلى صفحاتك.",
    tr: "Mesajlarınıza eklemek veya sayfalarınıza koymak için fotoğraf ya da video çekin.",
    ru: "Делайте фото и видео, чтобы прикреплять их к сообщениям или добавлять на свои страницы.",
  },
  NSMicrophoneUsageDescription: {
    en: "Record audio for voice input and for the videos you add to your pages.",
    zh: "录制音频，用于语音输入和你添加到页面的视频。",
    "zh-Hant": "錄製音訊，用於語音輸入和你加到頁面的影片。",
    ja: "音声入力とページに追加する動画のために音声を録音します。",
    ko: "음성 입력과 페이지에 추가하는 동영상에 사용할 소리를 녹음합니다.",
    es: "Graba audio para el dictado y para los vídeos que añadas a tus páginas.",
    fr: "Enregistrez le son pour la saisie vocale et les vidéos que vous ajoutez à vos pages.",
    de: "Nimm Ton für die Spracheingabe und für Videos auf, die du deinen Seiten hinzufügst.",
    "pt-BR": "Grave áudio para o ditado e para os vídeos que você adicionar às suas páginas.",
    it: "Registra l’audio per la dettatura e per i video che aggiungi alle tue pagine.",
    id: "Rekam audio untuk input suara dan video yang Anda tambahkan ke halaman.",
    vi: "Ghi âm để nhập liệu bằng giọng nói và cho các video bạn thêm vào trang.",
    th: "บันทึกเสียงสำหรับการป้อนข้อความด้วยเสียงและวิดีโอที่คุณเพิ่มลงในหน้า",
    hi: "वॉइस इनपुट और अपने पेजों में जोड़े जाने वाले वीडियो के लिए ऑडियो रिकॉर्ड करें।",
    ar: "سجّل الصوت للإدخال الصوتي ولمقاطع الفيديو التي تضيفها إلى صفحاتك.",
    tr: "Sesle giriş ve sayfalarınıza eklediğiniz videolar için ses kaydedin.",
    ru: "Записывайте звук для голосового ввода и видео, которые вы добавляете на свои страницы.",
  },
  NSPhotoLibraryAddUsageDescription: {
    en: "Save generated images to your photo library.",
    zh: "将生成的图片保存到你的照片图库。",
    "zh-Hant": "將生成的圖片儲存到你的照片圖庫。",
    ja: "生成した画像を写真ライブラリに保存します。",
    ko: "생성한 이미지를 사진 보관함에 저장합니다.",
    es: "Guarda las imágenes generadas en tu fototeca.",
    fr: "Enregistrez les images générées dans votre photothèque.",
    de: "Speichere generierte Bilder in deiner Fotomediathek.",
    "pt-BR": "Salve imagens geradas na sua fototeca.",
    it: "Salva le immagini generate nella tua libreria foto.",
    id: "Simpan gambar yang dibuat ke perpustakaan foto Anda.",
    vi: "Lưu hình ảnh đã tạo vào thư viện ảnh của bạn.",
    th: "บันทึกรูปภาพที่สร้างขึ้นลงในคลังรูปภาพของคุณ",
    hi: "बनाई गई इमेज को अपनी फ़ोटो लाइब्रेरी में सेव करें।",
    ar: "احفظ الصور المُنشأة في مكتبة الصور.",
    tr: "Oluşturulan görselleri fotoğraf arşivinize kaydedin.",
    ru: "Сохраняйте созданные изображения в медиатеку.",
  },
  NSPhotoLibraryUsageDescription: {
    en: "Show your recent photos for quick attachment to messages.",
    zh: "显示你最近的照片，以便快速添加到消息中。",
    "zh-Hant": "顯示你最近的照片，方便快速加入訊息中。",
    ja: "メッセージにすばやく添付できるよう、最近の写真を表示します。",
    ko: "메시지에 빠르게 첨부할 수 있도록 최근 사진을 표시합니다.",
    es: "Muestra tus fotos recientes para adjuntarlas rápidamente a los mensajes.",
    fr: "Affiche vos photos récentes pour les joindre rapidement aux messages.",
    de: "Zeigt deine letzten Fotos zum schnellen Anhängen an Nachrichten an.",
    "pt-BR": "Mostra suas fotos recentes para anexá-las rapidamente às mensagens.",
    it: "Mostra le tue foto recenti per allegarle rapidamente ai messaggi.",
    id: "Tampilkan foto terbaru Anda agar dapat dilampirkan dengan cepat ke pesan.",
    vi: "Hiển thị ảnh gần đây của bạn để đính kèm nhanh vào tin nhắn.",
    th: "แสดงรูปภาพล่าสุดของคุณเพื่อแนบไปกับข้อความได้อย่างรวดเร็ว",
    hi: "संदेशों में तुरंत अटैच करने के लिए आपकी हाल की फ़ोटो दिखाता है।",
    ar: "عرض صورك الأخيرة لإرفاقها بسرعة في الرسائل.",
    tr: "Mesajlara hızlıca eklemek için son fotoğraflarınızı gösterir.",
    ru: "Показывает ваши недавние фото для быстрого прикрепления к сообщениям.",
  },
};

function readLocaleEntries(locale: Locale): Map<string, Map<string, AndroidStringEntry>> {
  const dirName = NATIVE_LOCALE_RES_DIRS[locale];
  const dir = path.join(NATIVE_RES_DIR, dirName);
  const expected = defaultStringXmlFileNames();
  const actual = readdirSync(dir).filter((name) => name.startsWith("strings") && name.endsWith(".xml")).sort();
  if (actual.join("\n") !== expected.join("\n")) {
    throw new Error(`${dirName}: string files differ from values/: [${actual.join(", ")}] vs [${expected.join(", ")}]`);
  }
  return new Map(expected.map((fileName) => {
    const label = `${dirName}/${fileName}`;
    const entries = parseAndroidStringsXml(readFileSync(path.join(dir, fileName), "utf8"), label);
    return [fileName, new Map(entries.map((entry) => [entry.name, entry]))];
  }));
}

function valueOf(entry: AndroidStringEntry, label: string): string {
  const value = androidStringValue(entry.raw, label);
  formatSpecs(value, label);
  // scripts/native-strings.ts（Android 13 种语言的生成）用的是它自己的 unescapeAndroidString：两边读出的文字必须一样。
  // 它不处理 \n / \t / \u / 数字实体，这几种跳过；它会把带占位符的句子里的 %% 换成 %，比较前照做。
  if (!/\\[ntu#]|&#/.test(entry.raw)) {
    const reference = unescapeAndroidString(entry.raw);
    const comparable = reference.specs.length > 0 ? value.replace(/%%/g, "%") : value;
    if (comparable !== reference.text) {
      throw new Error(`${label}: ${JSON.stringify(value)} differs from unescapeAndroidString ${JSON.stringify(reference.text)}`);
    }
  }
  return value;
}

/**
 * 一种语言的全部文案，顺序是 res/values 的文件名、文件里的出现顺序（17 种语言相同），最后是 iOS 专有的 `IOS_ONLY_STRINGS`。
 * - 键集合以 res/values 为准：某种语言少了或多了键都报错，占位符不一致也报错。
 * - `ui_locale` 必须是这种语言的网页 Locale 代码。
 * - translatable="false" 的条目（只在 res/values 里有）每种语言都写英文原值：Android 靠资源回退读到它，
 *   lproj 之间没有回退，不写的话 L("键") 会返回键本身。
 */
export function iosStringEntries(locale: Locale): IosStringEntry[] {
  const base = readLocaleEntries("en");
  const target = locale === "en" ? base : readLocaleEntries(locale);
  const dirName = NATIVE_LOCALE_RES_DIRS[locale];
  const out: IosStringEntry[] = [];
  const seen = new Set<string>();
  for (const [fileName, baseEntries] of base) {
    const targetEntries = target.get(fileName)!;
    for (const name of targetEntries.keys()) {
      if (!baseEntries.has(name)) throw new Error(`${dirName}/${fileName}:${name} is not in values/${fileName}`);
    }
    for (const [name, baseEntry] of baseEntries) {
      if (seen.has(name)) throw new Error(`values/${fileName}: ${name} is defined in two files`);
      seen.add(name);
      const baseValue = valueOf(baseEntry, `values/${fileName}:${name}`);
      const own = targetEntries.get(name);
      let value: string;
      if (name === "ui_locale") {
        if (!own) throw new Error(`${dirName}/${fileName}: missing ui_locale`);
        value = valueOf(own, `${dirName}/${fileName}:${name}`);
        if (value !== locale) throw new Error(`${dirName}/${fileName}: ui_locale is "${value}", expected "${locale}"`);
      } else if (!baseEntry.translatable) {
        if (own && locale !== "en") throw new Error(`${dirName}/${fileName}:${name} is translatable="false" in values/ but translated here`);
        value = baseValue;
      } else {
        if (!own) throw new Error(`${dirName}/${fileName}: missing ${name}`);
        value = valueOf(own, `${dirName}/${fileName}:${name}`);
        if (formatSpecs(value).sort().join(" ") !== formatSpecs(baseValue).sort().join(" ")) {
          throw new Error(`${dirName}/${fileName}:${name}: placeholders differ from values/ (${JSON.stringify(value)} vs ${JSON.stringify(baseValue)})`);
        }
      }
      if (!value) throw new Error(`${dirName}/${fileName}:${name} is empty`);
      out.push({ key: name, value, file: fileName });
    }
  }
  for (const [key, values] of Object.entries(IOS_ONLY_STRINGS)) {
    if (seen.has(key)) throw new Error(`IOS_ONLY_STRINGS: ${key} is already an Android string`);
    const value = values[locale];
    if (!value) throw new Error(`IOS_ONLY_STRINGS: ${key} has no ${locale} text`);
    if (formatSpecs(value, key).sort().join(" ") !== formatSpecs(values.en, key).sort().join(" ")) {
      throw new Error(`IOS_ONLY_STRINGS:${key}: ${locale} placeholders differ from en`);
    }
    out.push({ key, value, file: IOS_ONLY_SECTION });
  }
  return out;
}

/** 一种语言的 Localizable.strings 的内容（UTF-8、LF）。 */
export function iosStringsFile(locale: Locale): string {
  const dirName = NATIVE_LOCALE_RES_DIRS[locale];
  const lines = [
    `/* Generated by scripts/gen-ios-strings.ts from the Android string resources (mobile/android/app/src/main/res/${dirName}). Do not edit by hand. */`,
  ];
  let file = "";
  for (const entry of iosStringEntries(locale)) {
    if (entry.file !== file) {
      file = entry.file;
      lines.push("", `/* ${file} */`);
    }
    lines.push(`"${entry.key}" = "${escapeStringsValue(entry.value, `${dirName}:${entry.key}`)}";`);
  }
  lines.push("");
  return lines.join("\n");
}

/** 一种语言的 InfoPlist.strings 的内容（UTF-8、LF）。 */
export function iosInfoPlistStringsFile(locale: Locale): string {
  const lines = ["/* Generated by scripts/gen-ios-strings.ts from INFO_PLIST_STRINGS (scripts/ios-strings.ts). Do not edit by hand. */", ""];
  for (const [key, values] of Object.entries(INFO_PLIST_STRINGS)) {
    const value = values[locale];
    if (!value) throw new Error(`INFO_PLIST_STRINGS: ${key} has no ${locale} text`);
    lines.push(`"${key}" = "${escapeStringsValue(value, `INFO_PLIST_STRINGS:${key}:${locale}`)}";`);
  }
  lines.push("");
  return lines.join("\n");
}

/** 全部 17 种语言：Localizable.strings 和 InfoPlist.strings 的路径 → 内容。 */
export function iosStringsFiles(): Map<string, string> {
  return new Map(LOCALES.flatMap((locale): [string, string][] => [
    [iosStringsPath(locale), iosStringsFile(locale)],
    [iosInfoPlistStringsPath(locale), iosInfoPlistStringsFile(locale)],
  ]));
}

/** Resources 下现有的 <名字>.lproj/ 里这两种文件（用来找出已经不在语言表里的旧文件）。 */
export function existingIosStringsPaths(): string[] {
  let names: string[];
  try {
    names = readdirSync(IOS_RESOURCES_DIR);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".lproj"))
    .flatMap((name) => [IOS_STRINGS_FILE, IOS_INFO_PLIST_STRINGS_FILE].map((file) => path.join(IOS_RESOURCES_DIR, name, file)))
    .filter((file) => {
      try {
        readFileSync(file);
        return true;
      } catch {
        return false;
      }
    })
    .sort();
}
