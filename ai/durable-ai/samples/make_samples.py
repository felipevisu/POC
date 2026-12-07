"""Generates the mock documents in this folder (fictitious people and company). Run: python3 make_samples.py (needs Pillow)."""
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

HERE = Path(__file__).parent
FONTS = Path("/System/Library/Fonts/Supplemental")


def font(size, bold=False):
    try:
        return ImageFont.truetype(str(FONTS / ("Arial Bold.ttf" if bold else "Arial.ttf")), size)
    except OSError:  # not on macOS: Pillow's built-in font
        return ImageFont.load_default(size)


def brl(v):
    return "R$ " + f"{v:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


def payslip(name, cpf, role, gross):
    inss, irrf = round(gross * 0.09, 2), round(gross * 0.12, 2)
    img = Image.new("RGB", (900, 620), "white")
    d = ImageDraw.Draw(img)
    d.rectangle([20, 20, 880, 600], outline="black", width=2)
    d.text((40, 40), "EMPRESA EXEMPLO LTDA", font=font(26, True), fill="black")
    d.text((40, 75), "CNPJ 00.000.000/0001-00  ·  Rua Exemplo, 100 - São Paulo/SP", font=font(16), fill="black")
    d.text((40, 115), "RECIBO DE PAGAMENTO DE SALÁRIO  ·  Referência: 11/2026", font=font(20, True), fill="black")
    d.line([40, 150, 860, 150], fill="black", width=1)
    for i, (k, v) in enumerate([("Funcionário", name), ("CPF", cpf), ("Cargo", role), ("Admissão", "03/02/2021")]):
        d.text((40, 165 + i * 28), f"{k}:", font=font(18, True), fill="black")
        d.text((200, 165 + i * 28), v, font=font(18), fill="black")
    d.line([40, 285, 860, 285], fill="black", width=1)
    d.text((40, 295), "Descrição", font=font(18, True), fill="black")
    d.text((520, 295), "Proventos", font=font(18, True), fill="black")
    d.text((700, 295), "Descontos", font=font(18, True), fill="black")
    rows = [("Salário base", brl(gross), ""), ("INSS", "", brl(inss)), ("IRRF", "", brl(irrf))]
    for i, (desc, earn, ded) in enumerate(rows):
        y = 330 + i * 30
        d.text((40, y), desc, font=font(18), fill="black")
        d.text((520, y), earn, font=font(18), fill="black")
        d.text((700, y), ded, font=font(18), fill="black")
    d.line([40, 430, 860, 430], fill="black", width=1)
    d.text((40, 445), "Total de proventos:", font=font(18, True), fill="black")
    d.text((520, 445), brl(gross), font=font(18), fill="black")
    d.text((40, 475), "Total de descontos:", font=font(18, True), fill="black")
    d.text((700, 475), brl(inss + irrf), font=font(18), fill="black")
    d.text((40, 520), "SALÁRIO LÍQUIDO:", font=font(22, True), fill="black")
    d.text((520, 520), brl(gross - inss - irrf), font=font(22, True), fill="black")
    return img


def receipt():
    img = Image.new("RGB", (500, 620), "white")
    d = ImageDraw.Draw(img)
    d.text((140, 30), "MERCADO EXEMPLO", font=font(24, True), fill="black")
    d.text((150, 65), "CUPOM FISCAL", font=font(18), fill="black")
    items = [("Arroz 5kg", 28.90), ("Feijão 1kg", 8.49), ("Café 500g", 19.90), ("Leite 1L x6", 32.94), ("Pão francês", 12.30)]
    for i, (k, v) in enumerate(items):
        d.text((40, 120 + i * 32), k, font=font(18), fill="black")
        d.text((340, 120 + i * 32), brl(v), font=font(18), fill="black")
    d.line([40, 300, 460, 300], fill="black")
    d.text((40, 315), "TOTAL", font=font(22, True), fill="black")
    d.text((320, 315), brl(sum(v for _, v in items)), font=font(22, True), fill="black")
    d.text((40, 380), "Pagamento: cartão de débito", font=font(16), fill="black")
    return img


if __name__ == "__main__":
    payslip("Ana Exemplo", "111.111.111-11", "Analista de Sistemas", 12000).save(HERE / "holerite-ana-12000.png")
    payslip("Ana Exemplo", "111.111.111-11", "Analista de Sistemas", 12000).save(HERE / "holerite-ana-12000.pdf")
    payslip("Bruno Exemplo", "222.222.222-22", "Assistente Administrativo", 6000).save(HERE / "holerite-bruno-6000.png")
    payslip("Carla Exemplo", "333.333.333-33", "Vendedora", 3000).save(HERE / "holerite-carla-3000.png")
    payslip("Bruno Exemplo", "222.222.222-22", "Estagiário", 1500).save(HERE / "holerite-bruno-1500-renda-baixa.png")
    payslip("Ana Exemplo", "111.111.111-11", "Analista de Sistemas", 12000).filter(
        ImageFilter.GaussianBlur(9)).save(HERE / "holerite-borrado.png")
    receipt().save(HERE / "cupom-mercado.png")
