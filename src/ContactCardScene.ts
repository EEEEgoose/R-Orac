import {Button, Column, Image, Row, Space, Text, UIScene, resources, state, type Size, type UI} from 'rapp'

// Start here: replace these fields with your own introduction.
const contact = {name: '张小明', title: 'Product Designer', email: 'xiaoming@example.com'}
const colors = {background: 0x060d0b, surface: 0x10231e, text: 0xf4fff9, muted: 0xa8c8ba, accent: 0x9de9c6}

export class ContactCardScene extends UIScene {
  private readonly width = state(540)
  private readonly height = state(220)
  private readonly detailsWidth = state(392)
  private readonly buttonWidth = state(190)
  private readonly detail = state('RayNeo · Shanghai')
  private readonly greeting = state(resources.getString('@strings/contact_greeting'))
  private readonly emailLabel = state(resources.getString('@strings/contact_email_show'))
  private greetings = 0
  private showEmail = false

  protected override onResize(size: Size): void {
    super.onResize(size)
    this.width.set(size.width)
    this.height.set(size.height)
    this.detailsWidth.set(Math.max(120, size.width - 148))
    this.buttonWidth.set(Math.max(54, (size.width - 160) / 2))
  }

  protected override buildContent(): UI {
    this.setFocusWrapEnabled(true)
    return Row({ align: 'center' }, [
      Column({ align: 'center', justify: 'center' }, [
        Image({res: '@avatar.svg'}).style({width: 80, height: 80}),
        Space(12),
        Text({ gravity: 'center', str: 'HELLO'}).style({width: 96, height: 20, fontSize: 14, textColor: colors.accent}),
        Text({ gravity: 'center', str: 'RAPP'}).style({width: 96, height: 20, fontSize: 14, textColor: colors.muted}),
      ]).style({width: 96, height: 188, background: colors.surface, borderRadius: 20}),
      Space(20),
      Column({ justify: 'center' }, [
        Text({str: contact.name}).style({width: this.detailsWidth, height: 36, fontSize: 28, textColor: colors.text}),
        Text({str: contact.title}).style({width: this.detailsWidth, height: 23, fontSize: 15, textColor: colors.muted}),
        Space(8),
        Text({str: this.detail}).style({width: this.detailsWidth, height: 24, fontSize: 14, textColor: colors.accent}),
        Space(12),
        Row({}, [
          Button({label: resources.getString('@strings/contact_say_hello')}).design({kind: 'primary'}).style({
            width: this.buttonWidth, height: 40, borderRadius: 12,
          }).onClick(() => this.greeting.set(resources.getString('@strings/contact_greeting_count').replace('{count}', String(++this.greetings)))),
          Space(12),
          Button({label: this.emailLabel}).design({kind: 'secondary'}).style({
            width: this.buttonWidth, height: 40, borderRadius: 12,
          }).onClick(() => {
            this.showEmail = !this.showEmail
            this.detail.set(this.showEmail ? contact.email : 'RayNeo · Shanghai')
            this.emailLabel.set(resources.getString(`@strings/${this.showEmail ? 'contact_email_hide' : 'contact_email_show'}`))
          }),
        ]),
        Space(10),
        Text({str: this.greeting}).style({width: this.detailsWidth, height: 22, fontSize: 13, textColor: colors.muted}),
      ]).style({width: this.detailsWidth, height: 188}),
    ]).style({width: this.width, height: this.height, padding: 16, background: colors.background})
  }
}
