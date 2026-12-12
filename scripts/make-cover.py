from PIL import Image,ImageDraw,ImageFont
import glob
S=1400
img=Image.new('RGB',(S,S),(16,24,40)); d=ImageDraw.Draw(img)
# gradient-ish circles
for i,r in enumerate(range(620,120,-40)):
    c=(16+i*3,24+i*4,40+i*6)
    d.ellipse([S/2-r,S/2-r-80,S/2+r,S/2+r-80],fill=c)
d.ellipse([S/2-300,S/2-380,S/2+300,S/2+220],outline=(0,174,236),width=28)
# play triangle
d.polygon([(S/2-90,S/2-230),(S/2-90,S/2+70),(S/2+170,S/2-80)],fill=(251,114,153))
fonts=glob.glob('/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf')+glob.glob('/usr/share/fonts/**/NotoSans-Bold.ttf',recursive=True)
f=ImageFont.truetype(fonts[0],190)
t='Bili2Pod'; bb=d.textbbox((0,0),t,font=f); d.text(((S-(bb[2]-bb[0]))/2,1010),t,font=f,fill=(255,255,255))
f2=ImageFont.truetype(fonts[0],64); t2='PRIVATE PODCAST'; bb=d.textbbox((0,0),t2,font=f2); d.text(((S-(bb[2]-bb[0]))/2,1240),t2,font=f2,fill=(140,180,220))
import os
os.makedirs('public', exist_ok=True)
img.save('public/podcast-cover.png')
print(img.size)
