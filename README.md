# Sổ tay từ vựng Android

Đây là bản web/PWA: chạy trong trình duyệt trên máy tính và Android, có thể thêm vào màn hình chính trên điện thoại và dùng ngoại tuyến sau lần mở đầu tiên. Đây **không phải file APK** để tải trực tiếp. Bản Python trên máy tính được giữ nguyên.

## Cài lên Android

PWA cần được mở từ một địa chỉ HTTPS để Android cho phép cài ứng dụng và dùng bộ nhớ ngoại tuyến.

1. Đưa toàn bộ nội dung thư mục này lên một dịch vụ web tĩnh có HTTPS (ví dụ GitHub Pages hoặc máy chủ HTTPS của bạn). Giữ nguyên `manifest.webmanifest`, `service-worker.js` và thư mục `icons` cạnh `index.html`.
2. Mở địa chỉ đó bằng Chrome trên điện thoại Android và chờ trang tải xong một lần.
3. Bấm **Cài ứng dụng** nếu nút đó xuất hiện trong trang; nếu không, mở menu Chrome rồi chọn **Cài đặt ứng dụng** hoặc **Thêm vào màn hình chính**.
4. Mở biểu tượng mới trên màn hình chính. Sau lần tải đầu, các màn hình và dữ liệu có thể dùng khi ngoại tuyến.

Không cần cài thư viện hay chạy máy chủ Python trên điện thoại. Để xem thử trên máy tính, mở Terminal ở thư mục này và chạy `python -m http.server 8000`; địa chỉ localhost chỉ phục vụ xem thử, còn cài đặt PWA cần HTTPS.

## Bật kho dùng chung giữa máy tính và điện thoại

Ứng dụng vẫn hoạt động với kho cục bộ nếu chưa cấu hình cloud. Để cùng một kho xuất hiện trên nhiều thiết bị, cần tạo một dự án Supabase của bạn; dữ liệu được lưu theo tài khoản và không có thông tin dự án nào được cấu hình sẵn trong bản tải về này.

1. Tạo dự án tại [Supabase](https://supabase.com/dashboard). Trong phần **Authentication → URL Configuration**, đặt địa chỉ website HTTPS làm Site URL. Nếu bật xác nhận email, hãy xác nhận email sau khi tạo tài khoản trong ứng dụng rồi đăng nhập.
2. Mở **SQL Editor** của dự án, dán nội dung `supabase_setup.sql` và chạy. Bảng bật Row Level Security và các chính sách chỉ cho phép tài khoản đọc/sửa hàng dữ liệu của chính mình.
3. Trong **Project Settings → API**, lấy **Project URL** và khóa công khai **anon** hoặc **publishable**. Mở `cloud-config.js` rồi điền hai giá trị vào `supabaseUrl` và `anonKey`.
4. Không đưa khóa `service_role` vào trang web. Khóa đó có quyền quản trị và không an toàn để công khai trong trình duyệt. Supabase cho phép gọi Data API từ trình duyệt; chính sách RLS trong file SQL giới hạn dữ liệu theo tài khoản.
5. Đưa lại toàn bộ thư mục ứng dụng lên nơi host tĩnh HTTPS. Mở cùng địa chỉ trên từng thiết bị, tạo tài khoản hoặc đăng nhập bằng cùng email và mật khẩu.
6. Lần đầu đăng nhập: nếu kho cloud trống, kho có sẵn trên thiết bị sẽ được tải lên; nếu thiết bị mới chưa có từ thì kho cloud sẽ được tải xuống. Nếu cả hai bên đều có dữ liệu khác nhau, ứng dụng giữ nguyên cả hai và hỏi bạn chọn kho nào.

Khi ngoại tuyến, thay đổi tiếp tục được lưu trên thiết bị. Ứng dụng đồng bộ khi có mạng lại; nếu phát hiện kho đã bị thay đổi ở thiết bị khác, nó sẽ hỏi bạn xử lý xung đột trước khi ghi đè. Hãy dùng tài khoản riêng và đăng xuất khỏi thiết bị dùng chung.

Bộ từ khởi tạo được đóng gói trong `initial-data.js` để thiết bị mới có thể nạp ngay. Vì đây là file của website tĩnh, nếu trang được công khai thì danh sách khởi tạo cũng có thể được khách truy cập xem; các dữ liệu sau đó lưu trong Supabase được giới hạn theo tài khoản bằng RLS.

Nếu Chrome không hiện lựa chọn cài, hãy kiểm tra trang đang dùng địa chỉ `https://` và đã tải đủ toàn bộ thư mục dự án. Nếu logo màn hình chính vẫn là icon cũ sau khi cập nhật, gỡ biểu tượng cũ khỏi màn hình chính, mở lại trang HTTPS rồi cài lại. Logo trong trang được vẽ trực tiếp bằng SVG; icon cài đặt dùng `icons/icon-192.png` và `icons/icon-512.png`.

## Tính năng

- Thêm cùng một từ với nhiều định nghĩa; mỗi mục từ + định nghĩa có bộ đếm và ngưỡng xóa riêng.
- Từ có nhãn loại từ ở cuối như `run (v)` vẫn được chấm đúng nếu nhập `run`; phần đáp án luôn hiện nguyên nhãn đã lưu.
- Mỗi định nghĩa có thể có nghĩa tiếng Việt riêng; sau câu ôn, ứng dụng hiện nghĩa tiếng Việt trước định nghĩa nếu người dùng đã nhập.
- Các mục cũ chưa có trường nghĩa tiếng Việt sẽ để trống cho đến khi bạn bổ sung ở **Quản lý kho → Chỉnh sửa**.
- Trong biểu mẫu thêm từ, nút **Thêm collocation** và **Thêm idiom** mở các ô nhập cụm và định nghĩa. Mỗi mục có bộ đếm và ngưỡng xóa riêng; cụm phải chứa từ gốc để tạo câu điền khuyết.
- Thêm phrasal verbs trong màn riêng, gồm cụm, định nghĩa, một hoặc nhiều từ nối và ngưỡng xóa riêng cho từng định nghĩa.
- Trang **Quản lý kho** cho phép sửa hoặc xóa từng từ, phrasal verb, collocation và idiom, kể cả các mục trùng từ/cụm.
- Chọn ôn riêng từ vựng, riêng phrasal verbs, riêng collocations và idioms, từ vựng cùng phrasal verbs, hoặc toàn bộ kho.
- Ôn định nghĩa bằng cách nối cặp, xem định nghĩa rồi nhập từ/cụm, hoặc trắc nghiệm bốn lựa chọn.
- Ôn từ nối bằng cách nối phrasal verb với connector, xem phrasal verb rồi nhập connector, hoặc trắc nghiệm bốn connector không trùng nhau.
- Ôn collocations và idioms theo định nghĩa; hoặc chọn **Điền khuyết collocations / idioms** để xem định nghĩa cùng cụm bị che từ gốc rồi tự nhập từ đó.
- Ở kiểu nối connector, mỗi phrasal verb có một thẻ ở cột từ nối; connector trùng được lặp thành thẻ riêng để số thẻ hai cột luôn bằng nhau.
- Trong lúc nối cặp, các thẻ giữ nguyên vị trí khi chọn; với cụm trùng động từ, tên cụm nằm trên định nghĩa.
- Khi ôn connector, ứng dụng che connector khỏi cụm được hiển thị để tránh lộ đáp án; cụm gốc vẫn được giữ nguyên trong kho.
- Nếu hai phrasal verbs trong cùng lượt có cùng động từ chính, ứng dụng hiện thêm định nghĩa cạnh mỗi cụm để phân biệt.
- Trong một lượt ôn theo định nghĩa, mỗi định nghĩa chỉ được chọn tối đa một lần, kể cả khi định nghĩa giống nhau xuất hiện ở nhiều mục.
- Một connector có thể ghép với nhiều phrasal verbs; câu trả lời được chấp nhận nếu khớp bất kỳ từ nối nào đã lưu cho cụm.
- Sau mỗi câu ôn, ứng dụng hiện nghĩa tiếng Việt riêng của mục rồi đến định nghĩa; bỏ qua dòng nghĩa Việt nếu để trống. Cả câu đúng lẫn câu sai đều giữ lời giải trên màn hình đến khi người học bấm **Câu tiếp theo**; không còn tự chuyển theo thời gian. Câu sai không tăng bộ đếm đúng.
- Từ vựng được tự viết hoa ký tự đầu khi nạp kho, thêm mới hoặc chỉnh sửa; phần còn lại của từ được giữ nguyên.
- Trang **Quản lý kho** có ô tìm kiếm và nút sửa/xóa riêng cho từng mục trong cả bốn kho. Khi sửa, bộ đếm đúng hiện tại được giữ nguyên.
- Cần ít nhất 2 mục đã lưu trong bốn kho để vào phần ôn. Trắc nghiệm định nghĩa cần 4 đáp án khác nhau; trắc nghiệm connector cần 4 từ nối khác nhau.
- Từ, phrasal verbs, collocations, idioms và thiết lập luôn được lưu cục bộ; sau khi cấu hình Supabase và đăng nhập, toàn bộ kho được đồng bộ theo tài khoản giữa trình duyệt máy tính và điện thoại. Bản Python độc lập chưa tự đồng bộ cloud.
- Để đưa từ máy tính sang Android, chép file `E:\Tuan\Apps\TuVungTiengAnh\vocabulary.json` vào điện thoại (ví dụ thư mục Downloads), rồi dùng nút **Nhập kho từ** và chọn file đó.
- Để đưa từ Android sang máy tính, dùng **Xuất kho từ**. Bản Python độc lập hiện chưa có màn hình ôn collocation/idiom; hãy dùng web/PWA cùng tài khoản cloud để giữ và ôn đủ cả bốn kho.

## Các file chính

- `index.html`: khung ứng dụng và metadata cài đặt.
- `styles.css`: màu sắc, bố cục, thẻ nội dung và nút được tối ưu cho máy tính lẫn màn hình điện thoại.
- `app.js`: chuẩn hóa và lưu bốn kho dữ liệu, chấm nhãn loại từ, nhập/sửa/xóa collocation và idiom, xử lý các dạng ôn, đăng nhập/đồng bộ Supabase và nhập/xuất JSON. Các hàm mới có chú thích tiếng Việt theo từng bước xử lý.
- `cloud-config.js`: chứa URL dự án và khóa công khai của Supabase; điền cấu hình trước khi đăng tải website.
- `initial-data.js`: bộ dữ liệu khởi tạo được sao chép từ `TuVungTiengAnh/vocabulary.json`; nạp một lần trên thiết bị mới nếu kho cục bộ đang trống. Khi đăng nhập tài khoản đã có kho cloud, dữ liệu cloud được ưu tiên.
- `supabase_setup.sql`: tạo bảng dữ liệu và chính sách RLS giới hạn mỗi tài khoản vào kho của chính mình.
- `manifest.webmanifest`: tên, màu và icon khi cài lên màn hình chính.
- `service-worker.js`: lưu file giao diện để dùng ngoại tuyến; phiên bản cache v15 để thiết bị nhận giao diện và tính năng mới.
- `generate_icons.py`: mã nguồn tạo hai icon PNG bằng thư viện chuẩn Python.
