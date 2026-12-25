import { plainToInstance } from 'class-transformer';
import { SanitizeHtml } from './sanitize-html.decorator';

class TestDto {
  @SanitizeHtml()
  content: unknown;
}

const clean = (content: unknown) => plainToInstance(TestDto, { content }).content;

describe('SanitizeHtml Decorator', () => {
  it('removes tags, and scripts with their content', () => {
    expect(clean('<p>Hello <script>alert("xss")</script><b onclick="x()">World</b></p>')).toBe('Hello World');
  });

  it.each(['زينب & علي', 'Tom & "Jerry" <3', "O'Brien", '5 < 6 > 4', 'https://x.test/?a=1&copy=2'])(
    'keeps %s as typed',
    (text) => {
      expect(clean(text)).toBe(text);
    },
  );

  it('repairs text that was stored encoded', () => {
    expect(clean('Tom &amp; Jerry &lt;3')).toBe('Tom & Jerry <3');
  });

  it.each([123, null])('ignores %s', (value) => {
    expect(clean(value)).toBe(value);
  });
});
