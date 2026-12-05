# teknoloji-akisi
# Teknoloji Akışı

Teknoloji, bilim ve akademi alanlarındaki güncel haberleri ve yayınları tek bir sayfada toplayan, kâr amacı gütmeyen kişisel bir haber ve yayın takip aracıdır.

**Adres:** https://beratdogan010.github.io/teknoloji-akisi/

---

## İçindekiler

- [Özellikler](#özellikler)
- [Kullanım](#kullanım)
- [Nasıl Çalışır](#nasıl-çalışır)
- [Kaynaklar](#kaynaklar)
- [Gizlilik](#gizlilik)
- [Telif ve Kullanım Hakları](#telif-ve-kullanım-hakları)
- [Sınırlamalar](#sınırlamalar)
- [Bilgisayar İçin Tarayıcı Eklentisi](#bilgisayar-için-tarayıcı-eklentisi)
- [Proje Yapısı](#proje-yapısı)
- [Lisans](#lisans)
- [İletişim](#i̇letişim)

---

## Özellikler

- **Üç ayrı akış:** Teknoloji, Bilim ve Akademi
- **Türkçe ve İngilizce kaynaklar:** Dil seçimiyle süzülebilir
- **Akademik yayın takibi:** Altı ana alan ve 75 alt başlıkta dergi makaleleri, konferans bildirileri ve arXiv ön baskıları
- **Önem sırası:** Akademik yayınlar; yayın yerinin etkisi, atıf sayısı ve yenilik birlikte değerlendirilerek sıralanır
- **Süzgeçler:** Yayın türüne (dergi, konferans, ön baskı) ve yayın yerinin etkisine göre süzme
- **Arama ve okundu işareti:** Başlıklarda arama, okunan haberlerin işaretlenmesi, yalnızca okunmamışları gösterme
- **Otomatik güncelleme:** Yeni haberler akışı kaydırmadan "yeni haber" düğmesiyle eklenir
- **Mobil uyumlu:** Telefonda ana ekrana eklenerek uygulama gibi kullanılabilir
- **Kurulum gerektirmez:** Herhangi bir tarayıcıdan adres üzerinden açılır

## Kullanım

### Haber akışları

1. Üst kısımdaki **Teknoloji**, **Bilim** veya **Akademi** sekmesini seçin.
2. **Tümü / Türkçe / İngilizce** düğmeleriyle dili belirleyin.
3. **Kaynakları göster** düğmesiyle kaynak listesini açabilir, istemediğiniz kaynakları gizleyebilirsiniz.

### Akademi bölümü

1. Akademi sekmesinde bir ana alan seçin: Bilgisayar Mühendisliği, Elektrik-Elektronik Mühendisliği, Makine Mühendisliği, Fizik, Kimya veya Biyoloji.
2. **Alt başlıkları göster** düğmesiyle açılan listeden takip etmek istediğiniz alt başlıklara tıklayın. Başında "✓" olan başlıklar takip edilir.
3. Süzgeçlerle sonuçları daraltın:

| Süzgeç | Seçenekler |
|---|---|
| Sıralama | Önem sırasına göre (varsayılan), En yeni önce |
| Yayın türü | Tümü, Dergi, Konferans, Ön baskı (arXiv) |
| Yayın yeri | Tümü, Yalnızca yüksek etkili yayın yerleri |

### Telefonda kullanım

Adresi telefonunuzun tarayıcısında açın ve tarayıcı menüsünden **Ana ekrana ekle** seçeneğini kullanın. Sayfa ana ekranda bir uygulama simgesi olarak yer alır.

Ekranda daha fazla haber görmek için sağ üstteki **Seçenekler** düğmesiyle diğer satırları gizleyebilirsiniz.

## Nasıl Çalışır

```
GitHub Actions (30 dakikada bir)
        │
        ├── Haber kaynaklarının RSS beslemelerini okur
        └── Başlık, bağlantı ve tarihleri data/feeds.json dosyasına yazar
                │
                ▼
        GitHub Pages (yayındaki sayfa)
                │
                ├── Teknoloji ve Bilim: data/feeds.json dosyasını okur
                └── Akademi: OpenAlex API'sine tarayıcıdan doğrudan bağlanır
```

- **Haberler:** GitHub Actions üzerinde çalışan bir görev, yarım saatte bir kaynakların RSS beslemelerini okur ve sayfayla birlikte yayımlar. Toplanan veriler depoya kaydedilmez, yalnızca yayına konur.
- **Akademik yayınlar:** [OpenAlex](https://openalex.org) üzerinden alınır. OpenAlex; Crossref, PubMed, arXiv ve kurumsal arşivler gibi kaynaklardan derlenen, açık lisanslı bir akademik yayın dizinidir.
- **Önem puanı:** Her yayın için üç ölçüt birleştirilir:
  - Yayın yerinin etkisi (son iki yılda makale başına ortalama atıf)
  - Yayının aldığı atıf sayısı
  - Yayının ne kadar yeni olduğu

## Kaynaklar

| Akış | Kaynak sayısı | Dil |
|---|---|---|
| Teknoloji | 50 | 10 Türkçe, 40 İngilizce |
| Bilim | 47 | 7 Türkçe, 40 İngilizce |
| Akademi | 6 ana alan, 75 alt başlık | Türkçe ve İngilizce |

Kaynakların tam listesi [`sources.json`](sources.json) dosyasında yer almaktadır.

## Gizlilik

- Sayfa hiçbir kişisel veri toplamaz ve herhangi bir sunucuya veri göndermez.
- Okundu işaretleri, takip edilen alt başlıklar ve ayarlar yalnızca kullanıcının kendi tarayıcısında saklanır.
- Kullanıcı hesabı, çerez tabanlı takip veya analiz aracı bulunmaz.
- Sayfa arama motorlarının dizinine kapalıdır.

## Telif ve Kullanım Hakları

- Haberlerin ve yayınların tüm hakları ilgili yayıncılara aittir.
- Sayfada yalnızca **başlık, kaynak adı, tarih ve orijinal içeriğe bağlantı** gösterilir. Haber metinleri kopyalanmaz veya yeniden yayımlanmaz; okuyucu her zaman içeriğin orijinal sayfasına yönlendirilir.
- Akademik yayın bilgileri OpenAlex'ten alınır ve [CC0](https://creativecommons.org/publicdomain/zero/1.0/) lisansı kapsamındadır.
- Proje ticari bir amaç taşımaz; reklam veya ücretli içerik barındırmaz.

Bir kaynağın listeden çıkarılmasını isteyen yayıncılar [Issues](https://github.com/beratdogan010/teknoloji-akisi/issues) bölümünden talepte bulunabilir; talepler en kısa sürede değerlendirilir.

## Sınırlamalar

- **Gecikme:** Haberler yarım saatte bir toplandığı için akışa 30–45 dakika gecikmeyle düşebilir.
- **Erişilemeyen kaynaklar:** Bazı siteler otomatik isteklere kapalı olduğundan bu kaynaklardan zaman zaman haber alınamayabilir. Kaynak listesinde kırmızı işaretli kaynaklar o an erişilemeyen kaynaklardır.
- **Akademik kapsam:** Akademi bölümü yeni yayınları takip etmek için tasarlanmıştır. Sistematik literatür taramalarında Scopus, Web of Science gibi veritabanlarının yerine geçmez.
- **Atıf sayıları:** OpenAlex'teki atıf sayıları diğer veritabanlarındaki değerlerden farklı olabilir.
- **Özetler:** Bazı yayıncılar özetleri paylaşmadığından her yayında özet bulunmayabilir.
- **Günlük sorgu sınırı:** OpenAlex, aynı internet bağlantısını kullanan kullanıcılar için ortak bir günlük ücretsiz sorgu sınırı uygular. Sınır dolduğunda akademik veriler ertesi gün yenilenir.

## Bilgisayar İçin Tarayıcı Eklentisi

Chrome ve Edge için hazırlanan eklenti sürümü, haberleri GitHub'ı beklemeden doğrudan kaynak sitelerden çeker. Bu sayede haberler gecikmesiz gelir.

**Kurulum:**

1. Tarayıcıda `chrome://extensions` (Edge için `edge://extensions`) adresini açın.
2. **Geliştirici modu**nu etkinleştirin.
3. **Paketlenmemiş öğe yükle** seçeneğiyle eklenti klasörünü seçin.

Eklenti yalnızca kaynak sitelerin adreslerine erişim izni ister ve isteklere kullanıcı çerezlerini eklemez.

## Proje Yapısı

```
teknoloji-akisi/
├── index.html                       Sayfa yapısı ve stiller
├── app.js                           Sayfa mantığı (akışlar, süzgeçler, sıralama)
├── sources.json                     Haber kaynakları ve akademik alt başlıklar
├── robots.txt                       Arama motoru dizinine kapatma
├── scripts/
│   └── fetch_feeds.py               Haber toplama betiği
└── .github/workflows/
    └── haberleri-topla.yml          Zamanlanmış toplama ve yayımlama görevi
```

## Lisans

Bu deponun kaynak kodu MIT Lisansı ile paylaşılmaktadır. Lisans yalnızca kodu kapsar; sayfada gösterilen haber ve yayın içerikleri kapsam dışındadır ve ilgili yayıncılara aittir.

## İletişim

Öneri, hata bildirimi ve kaynak çıkarma talepleri için [Issues](https://github.com/beratdogan010/teknoloji-akisi/issues) bölümünü kullanabilirsiniz.
